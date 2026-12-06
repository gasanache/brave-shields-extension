// @ts-nocheck
/**
 * YouTube SABR backoff fix — runs in MAIN world at document_start.
 *
 * Based on Brave's brave-yt-sabr-fix.js (brave/adblock-resources, MPL-2.0, same
 * license as the adblock engine this extension uses), extended with uBlock Origin's
 * ad-free player request (uAssets quick-fixes, Dec 2026): the player request is
 * edited so YouTube never schedules the ad slot, which removes the wait instead of
 * reloading the video after it shows up.
 * YouTube's SABR stream sends a backoffTimeMs — the ad-slot wait. Once the ad is
 * blocked that wait remains as a multi-second spinner; this neutralizes it and forces
 * a fresh ad-free session. Original technique: https://iter.ca/post/yt-adblock/
 * Source: https://github.com/brave/adblock-resources
 */
// YouTube's SABR (Server Adaptive Bitrate) protocol sends a backoffTimeMs
// value telling the player to wait before requesting video data. This
// covers the ad slot duration. Without an adblocker the ad fills the wait,
// so the user never notices. With an adblocker, the ad is blocked but the
// backoff remains, causing a 4-16 second spinner.
// From: https://iter.ca/post/yt-adblock/
//
// The fix intercepts SABR streaming responses and looks for a real backoff
// (backoffTimeMs in the protobuf). When one is found it does two things:
//
// 1. Fresh ad-free session: if the backoff is blocking initial playback,
//    set isInlinePlaybackNoAd on the player's video data (telling it there's
//    no ad slot), then call cancelPlayback() + loadVideoById() to force a new
//    SABR session with no ad slot. Guarded per video and only before playback
//    starts, so no-ad videos and mid-playback pacing backoffs are left alone.
//
// 2. Backoff patching: the backoffTimeMs value is rewritten regardless, as a
//    fallback for when the fresh session still carries a backoff and to smooth
//    the normal pacing backoffs that occur mid-playback.
//
(function() {
    // Opt-in log for diagnosing stalls: in the YouTube tab's console run
    // localStorage.setItem('shields.debug', '1') and reload; removeItem to stop.
    let DEBUG = false;
    try { DEBUG = localStorage.getItem('shields.debug') === '1'; } catch (e) {}
    const LOG_PREFIX = '[yt-sabr-fix]';
    const startTime = Date.now();
    const elapsed = () => ((Date.now() - startTime) / 1000).toFixed(2) + 's';
    const log = (...args) => { if (DEBUG) console.log(LOG_PREFIX, elapsed(), ...args); };

    // Premium accounts have no ads and no backoff, nothing to do. We can't check
    // this up front: the scriptlet runs at document_start (so it can wrap fetch
    // before YouTube grabs its own reference), but the masthead logo doesn't
    // exist yet, so the selector would always miss. Instead resolve it lazily and
    // memoize — by the time any SABR fetch fires the logo is present. Stays null
    // (unknown) until the DOM can answer, so we never cache a premature "false".
    let premiumCached = null;
    function isPremium() {
        if (premiumCached !== null) return premiumCached;
        try {
            if (window.ytInitialData?.topbar?.desktopTopbarRenderer?.logo?.topbarLogoRenderer
                    ?.iconImage?.iconType === 'YOUTUBE_PREMIUM_LOGO') return (premiumCached = true);
        } catch (e) {}
        const masthead = document.getElementById('masthead');
        if (masthead?.getAttribute('logo-type') === 'YOUTUBE_PREMIUM_LOGO') return (premiumCached = true);
        const logo = document.querySelector('a#logo[title]');
        if (!logo) return false; // DOM not ready — don't cache this answer
        premiumCached = /premium/i.test(logo.getAttribute('title') || '');
        return premiumCached;
    }

    // ---- Ad-free player request (uBlock Origin technique) ----
    // Ask YouTube for the video in a way that comes back without an ad slot, so the
    // SABR stream has no backoff and playback starts at once. Each variant is a
    // different request shape YouTube serves ad-free; if one stops working (the
    // stream still backs off, or YouTube answers "content not available") the next
    // one is used. Only on www.youtube.com, never on /tv. A fresh page load gets its
    // player response inline with the HTML, so the first video after a hard load can
    // still need one reload; every video opened after that is requested ad-free.
    // Order is by live testing (Dec 2026): eafg started every clicked video with no
    // ad slot; oaeb still backed off on some; channel was refused outright.
    const isEmbed = location.pathname.startsWith('/embed/');
    const VARIANTS = location.hostname !== 'www.youtube.com' || location.pathname.startsWith('/tv')
        ? []
        : isEmbed ? ['eafg', 'channel'] : ['eafg', 'oaeb', 'channel'];
    // Remember which variant last worked so the next page load starts with it
    // instead of failing through the list again.
    const VARIANT_KEY = 'shields.ytVariant' + (isEmbed ? '.embed' : '');
    let variantIdx = 0;
    try {
        const saved = parseInt(localStorage.getItem(VARIANT_KEY) || '0', 10);
        if (saved > 0 && saved < VARIANTS.length) variantIdx = saved;
    } catch (e) {}
    // Only a hard refusal is remembered across page loads; a backoff or stall can
    // be the network or a one-off, so that switch lasts for this page only.
    function nextVariant(persist) {
        variantIdx++;
        if (!persist) return;
        try { localStorage.setItem(VARIANT_KEY, String(variantIdx < VARIANTS.length ? variantIdx : 0)); } catch (e) {}
    }
    let spoofedVid = null; // videoId of the last player request we edited
    let spoofedVia = null; // 'player' or 'get_watch'
    let plainVid = null; // last-resort reload of this video goes out unedited
    const currentVariant = () => (variantIdx < VARIANTS.length && !isPremium() ? VARIANTS[variantIdx] : null);

    function editPlayerRequest(body) {
        if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
        // Clicking a video fetches /youtubei/v1/get_watch: { context, playerRequest,
        // watchNextRequest }. Edit the nested player request with the shared context.
        if (body.playerRequest && body.watchNextRequest && body.context?.client) {
            const edited = editPlayerRequest({ ...body.playerRequest, context: body.context, attestationRequest: 1 });
            if (edited.context === body.context) return body; // nothing changed
            spoofedVia = 'get_watch';
            const { context, attestationRequest, ...playerRequest } = edited;
            return { ...body, context, playerRequest };
        }
        const client = body.context?.client;
        if (!client || typeof body.videoId !== 'string') return body;
        const watch = 'attestationRequest' in body;
        const embedCfg = 'serializedThirdPartyEmbedConfig' in body;
        const embedCtx = !!body.context?.thirdParty?.embeddedPlayerContext;
        if (!watch && !embedCfg && !embedCtx) return body;
        const v = currentVariant();
        if (!v || body.videoId === plainVid) return body;

        const out = { ...body, context: { ...body.context, client: { ...client } } };
        if (v === 'channel') {
            if ((watch && client.clientName === 'WEB') ||
                (embedCfg && client.clientName === 'WEB_EMBEDDED_PLAYER')) {
                out.context.client.clientScreen = 'CHANNEL';
            }
        } else if (v === 'oaeb') {
            if (watch) out.params = 'oAEBogYBLg';
        } else if (v === 'eafg') {
            if (watch || embedCfg) out.params = 'eAFgAQ';
        }
        const cpc = body.playbackContext?.contentPlaybackContext;
        if ((watch || embedCtx) && cpc && typeof cpc.referer === 'string' && !cpc.referer.endsWith('#reloadxhr')) {
            out.playbackContext = {
                ...body.playbackContext,
                contentPlaybackContext: { ...cpc, referer: cpc.referer + '#reloadxhr' },
            };
        }
        spoofedVid = body.videoId;
        spoofedVia = 'player';
        log('ad-free request', v, 'for', body.videoId);
        return out;
    }

    if (VARIANTS.length) {
        JSON.stringify = new Proxy(JSON.stringify, {
            apply(target, self, args) {
                if (args.length) {
                    try { args[0] = editPlayerRequest(args[0]); } catch (e) {}
                }
                return Reflect.apply(target, self, args);
            },
        });

        // YouTube parks a 17 s timer on pages it suspects of ad blocking; run it
        // right away instead (uBO: nano-stb, [native code], 17000, 0.001).
        window.setTimeout = new Proxy(window.setTimeout, {
            apply(target, self, args) {
                try {
                    if (args[1] === 17000 && typeof args[0] === 'function' &&
                        Function.prototype.toString.call(args[0]).includes('[native code]')) {
                        args[1] = 17;
                    }
                } catch (e) {}
                return Reflect.apply(target, self, args);
            },
        });
    }

    function currentVideoId() {
        try {
            const v = new URL(window.location.href).searchParams.get('v');
            if (v) return v;
        } catch (e) {}
        const m = location.pathname.match(/^\/embed\/([\w-]{11})/);
        return m ? m[1] : null;
    }

    // Where the video should start: the response's start time, else ?t= / &t=
    // (90, 90s, 1m30s, 1h2m3s).
    function startSeconds(player) {
        try {
            const s = player?.getPlayerResponse?.()?.playerConfig?.playbackStartConfig?.startSeconds;
            if (s) return Number(s) || 0;
        } catch (e) {}
        const t = new URL(window.location.href).searchParams.get('t') || '';
        if (/^\d+s?$/.test(t)) return parseInt(t, 10);
        const m = t.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
        return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
    }

    // loadVideoById drops the playlist the video was opened from; put it back.
    function restorePlaylist(player) {
        if (!location.href.includes('list=') || player.getPlaylistId?.()) return;
        const mgr = document.querySelector('yt-playlist-manager');
        const data = mgr?.getPlaylistData?.();
        if (!data) return;
        mgr.setPlaylistData?.(data);
        mgr.setPlayerPlaybackControlData?.({ playlistPanelRenderer: data });
    }

    // Force a fresh ad-free SABR session. Called when a real backoff shows up in
    // the SABR stream (an ad slot) or YouTube refuses the edited request. If the
    // session being replaced came from an edited request, that variant didn't work
    // and the next one is used. At most MAX_RELOADS per video, so a session that
    // keeps backing off falls back to patching instead of looping; skipped once
    // playback has started (a mid-playback backoff is normal pacing).
    const MAX_RELOADS = 4; // one per variant, the first reload of a page load, a plain last try
    const RELOAD_DELAY_MS = 250; // let cancelPlayback settle before the new load
    let reloadVid = null;
    let reloadCount = 0;
    let reloading = false; // a reload is in flight; the old session's backoffs still arrive
    const realLoads = new WeakMap(); // player -> its real loadVideoById
    function forceFreshSession(why, vid) {
        vid = vid || currentVideoId();
        if (!vid || reloading) return;
        if (vid !== reloadVid) { reloadVid = vid; reloadCount = 0; }
        if (reloadCount >= MAX_RELOADS) return;
        const player = document.querySelector('#movie_player');
        if (!player?.cancelPlayback || !player?.loadVideoById) return;
        const start = startSeconds(player);
        const video = document.querySelector('video');
        if (why !== 'unplayable' && video && video.currentTime - start > 1) return;
        reloadCount++;
        reloading = true;
        stallSince = 0;
        // A variant has failed when YouTube refuses it, or when a /player request
        // made with it still gets an ad slot. A get_watch load can back off even
        // with a working variant; the reload goes through /player and usually
        // comes back clean, so keep the variant for that.
        if (spoofedVid === vid && (why === 'unplayable' || spoofedVia === 'player')) nextVariant(why === 'unplayable');
        // Last attempt: ask the plain way (ad fields still get stripped, worst case
        // is the old countdown wait instead of a stuck player).
        if (reloadCount >= MAX_RELOADS) plainVid = vid;
        spoofedVid = null;

        // Set the no-ad flag before reloading so the new session picks it up
        const vd = player.getVideoData?.();
        if (vd) vd.isInlinePlaybackNoAd = true;

        try { player.cancelPlayback(); } catch (e) {}

        if (!realLoads.has(player)) realLoads.set(player, player.loadVideoById);
        const realLoad = realLoads.get(player);
        player.loadVideoById = () => {}; // suppress outside reloads while we swap
        setTimeout(() => {
            player.loadVideoById = realLoad;
            try { realLoad.call(player, vid, start); } catch (e) {}
            // Backoffs from the session we just dropped can still trickle in.
            setTimeout(() => { reloading = false; }, 1500);
            // On in-playlist "next", loadVideoById creates fresh videoData and the
            // no-ad flag we set earlier is lost, so the reloaded session gets its own
            // ad slot. Re-assert the flag on the new videoData right after the load —
            // before the new SABR request fires — and again briefly after. Also nudge
            // play so it doesn't land paused.
            const reassert = () => {
                try {
                    const vd2 = player.getVideoData && player.getVideoData();
                    if (vd2) vd2.isInlinePlaybackNoAd = true;
                    player.playVideo && player.playVideo();
                    log('reasserted no-ad for', vd2 && (vd2.video_id || vd2.videoId));
                } catch (e) {}
            };
            reassert();
            setTimeout(reassert, 300);
            setTimeout(reassert, 700);
            setTimeout(() => { try { restorePlaylist(player); } catch (e) {} }, 1000);
        }, RELOAD_DELAY_MS);
        log('forced fresh ad-free session for', vid, '(' + why + ')', 'variant', currentVariant());
    }

    // Stall watchdog. Not every stuck session shows a backoff we can see — some
    // just never send media (the "Experiencing interruptions?" toast). If the main
    // video sits at its start with nothing buffered for STALL_MS, reload it, the
    // same thing a page reload does, without losing the page.
    const STALL_MS = 3000;
    let stallSince = 0;
    let stallVid = null;
    if (location.hostname === 'www.youtube.com') {
        setInterval(function() {
            try {
                const vid = currentVideoId();
                const player = document.querySelector('#movie_player');
                const video = player?.querySelector('video.html5-main-video');
                if (!vid || !video || reloading || document.hidden ||
                    player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting')) {
                    stallSince = 0; return;
                }
                const state = player.getPlayerState?.(); // -1 unstarted, 3 buffering, 2 paused
                const start = startSeconds(player);
                const b = video.buffered;
                const ahead = b.length ? b.end(b.length - 1) - video.currentTime : 0;
                // Only while the player is trying to play: a video waiting for the
                // user to press play (autoplay off) is not a stall.
                const stuck = (state === 3 || (state === -1 && !video.paused)) &&
                    video.readyState < 3 && ahead < 0.1 && video.currentTime - start < 0.5;
                if (!stuck || vid !== stallVid) { stallVid = vid; stallSince = stuck ? Date.now() : 0; return; }
                if (!stallSince) { stallSince = Date.now(); return; }
                if (Date.now() - stallSince >= STALL_MS) {
                    stallSince = 0;
                    log('stalled', STALL_MS + 'ms on', vid, 'state', state, 'rs', video.readyState);
                    forceFreshSession('stall', vid);
                }
            } catch (e) {}
        }, 500);
    }

    // YouTube answers a request shape it has caught with "This content isn't
    // available" (support article 3037019). Switch variant and reload.
    if (VARIANTS.length) {
        setInterval(function() {
            if (!spoofedVid) return;
            try {
                const player = document.querySelector('#movie_player');
                const pr = player?.getPlayerResponse?.();
                const ps = pr?.playabilityStatus;
                const vid = pr?.videoDetails?.videoId;
                if (ps?.status !== 'UNPLAYABLE' || vid !== spoofedVid || vid !== currentVideoId()) return;
                const es = ps.errorScreen;
                if (es?.playerErrorMessageRenderer?.playerCaptchaViewModel) return;
                const runs = JSON.stringify(es?.playerErrorMessageRenderer?.subreason?.runs ||
                    es?.playerInterstitialRenderer?.content?.interstitialViewModel?.description?.commandRuns) || '';
                if (runs.includes('WEB_PAGE_TYPE_UNKNOWN') && runs.includes('support.google.com/youtube/answer/3037019')) {
                    forceFreshSession('unplayable', vid);
                }
            } catch (e) {}
        }, 1000);
    }

    // Intercept SABR responses: detect a real backoff, force a fresh ad-free
    // session if needed (see forceFreshSession above), and patch backoffTimeMs.
    // Tee the body so media chunks (>=1000 bytes) pass through untouched
    // — only the small control messages carrying the backoff field get
    // buffered and re-emitted as a synthesized Response.
    const realFetch = window.fetch;

    window.fetch = function(resource, init) {
        const url = typeof resource === 'string' ? resource : (resource?.url || '');

        // Premium has no ad backoff — skip the tee/scan entirely (re-checked
        // cheaply per request; resolves once the masthead has rendered).
        if (url.includes('googlevideo.com') && url.includes('sabr=1') && !isPremium()) {
            let rn = '';
            try { rn = new URL(url).searchParams.get('rn') || ''; } catch(e) {}
            log('SABR fetch rn=' + rn);

            return realFetch.apply(this, arguments).then(function(response) {
                if (!response.ok || !response.body) return response;
                // Tee defensively: if it throws (locked stream, browser quirk),
                // hand the original response back to avoid breaking the video entirely.
                let pass, scan, reinit;
                try {
                    [pass, scan] = response.body.tee();
                    reinit = { status: response.status, statusText: response.statusText, headers: response.headers };
                } catch (e) {
                    return response;
                }
                return readStream(scan.getReader(), 1000).then(function(bytes) {
                    if (bytes === null) {
                        log('SABR done rn=' + rn);
                        return new Response(pass, reinit);
                    }
                    log('small response rn=' + rn, 'size=' + bytes.length);
                    // A real backoff = an ad slot. YouTube withholds the media for
                    // the full slot regardless of the (patched) backoff value, so the
                    // patch alone can't skip it — we MUST force a fresh no-ad session.
                    // The patch still runs as a fallback and to smooth pacing backoffs.
                    if (patchBackoffField(bytes, rn)) forceFreshSession('backoff');
                    const out = new Response(bytes, reinit);
                    try {
                        Object.defineProperty(out, 'url', { value: response.url, configurable: true });
                        Object.defineProperty(out, 'type', { value: response.type, configurable: true });
                    } catch(e) {}
                    return out;
                });
            });
        }

        return realFetch.apply(this, arguments);
    };

    // Read a stream into a Uint8Array. If earlyExitThreshold is set and the
    // accumulated bytes cross it, cancel the reader and return null — used
    // to bail out of buffering when the response is clearly a media chunk
    // and should stream straight to the player instead.
    function readStream(reader, earlyExitThreshold) {
        const chunks = [];
        let total = 0;
        return reader.read().then(function pump(result) {
            if (result.done) {
                const merged = new Uint8Array(total);
                for (let i = 0, off = 0; i < chunks.length; off += chunks[i].length, i++)
                    merged.set(chunks[i], off);
                return merged;
            }
            chunks.push(result.value);
            total += result.value.length;
            if (earlyExitThreshold && total >= earlyExitThreshold) {
                try { reader.cancel(); } catch(e) {}
                return null;
            }
            return reader.read().then(pump);
        });
    }

    // Scan for protobuf field 4 (backoffTimeMs) and rewrite values > 500ms
    // to a small random value (50-150ms, looks like natural backoff noise
    // rather than a clean zero). Protobuf wire format: field 4, wire type
    // 0 (varint) = tag byte 0x20 (field_number << 3 | wire_type = 4 << 3
    // | 0). The varint uses 7 bits per byte with 0x80 as continuation
    // flag. We rewrite the varint in place, keeping the same byte count
    // so the message structure stays valid.
    function patchBackoffField(bytes, rn) {
        let patched = false;
        for (let i = 0; i < bytes.length - 2; i++) {
            if (bytes[i] !== 0x20) continue;
            let val = 0, shift = 0, end = i + 1;
            while (end < bytes.length && shift < 35) {
                val |= (bytes[end] & 0x7f) << shift;
                if (!(bytes[end] & 0x80)) { end++; break; }
                shift += 7;
                end++;
            }
            if (val > 500 && val < 100000) {
                const target = 50 + Math.floor(Math.random() * 100);
                log('PATCH backoff=' + val + 'ms → ' + target + 'ms at offset=' + i, 'rn=' + rn);
                let pos = i + 1, remaining = target;
                while (pos < end - 1) {
                    bytes[pos++] = (remaining & 0x7f) | 0x80;
                    remaining >>>= 7;
                }
                bytes[pos] = remaining & 0x7f;
                patched = true;
            }
        }
        return patched;
    }

    if (DEBUG) {
        let lastRS = -1;
        setInterval(function() {
            const v = document.querySelector('video');
            if (!v) return;
            if (v.readyState !== lastRS) {
                const buf = v.buffered.length > 0 ? v.buffered.end(0).toFixed(1) : '0';
                log('VIDEO rs=' + v.readyState, 'ct=' + v.currentTime.toFixed(1), 'buf=' + buf, v.paused ? 'paused' : 'playing');
                lastRS = v.readyState;
            }
        }, 200);
    }

    log('loaded');
})();

