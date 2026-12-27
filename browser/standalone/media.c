#include "host.h"
#include <emscripten.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

EM_JS_DEPS(miles_deps, "$FS,$UTF8ToString,$stringToUTF8");

// The game treats Miles handles as opaque. Keep the graph and decoded data
// outside guest memory; only AIL_last_error returns a dereferenceable pointer.
static char error[256];

EM_JS(int, miles, (const char *api, uint32_t handle, uint32_t x, float left, float right, char *message), {
    const op = UTF8ToString(api).split('@')[0];
    let m = Module['dotcAudio'];
    try {
        if (op === 'startup') {
            if (m) return 1;
            const ctx = new AudioContext();
            const master = ctx.createGain();
            master.connect(ctx.destination);
            const unlock = () => {
                if (ctx.state === 'suspended') ctx.resume();
            };
            window.addEventListener('pointerup', unlock);
            window.addEventListener('keydown', unlock);
            Module['dotcAudio'] = {ctx, master, unlock, voices: new Map(), next: 2};
            return 1;
        }
        if (!m) return 0;
        const {ctx, master, voices} = m;
        if (op === 'shutdown') {
            window.removeEventListener('pointerup', m.unlock);
            window.removeEventListener('keydown', m.unlock);
            ctx.close();
            Module['dotcAudio'] = null;
            return 0;
        }
        if (op === 'open_digital_driver') return 1;
        if (op === 'set_digital_master_volume_level') {
            master.gain.value = left;
            return 0;
        }

        // SND banks contain PCM16 RIFFs. Individual WAVs are Microsoft IMA
        // ADPCM, which decodeAudioData does not reliably support.
        function wave(bytes) {
            const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
            const u16 = p => d.getUint16(p, true);
            const u32 = p => d.getUint32(p, true);
            const end = 8 + u32(4);
            if (u32(0) !== 0x46464952 || u32(8) !== 0x45564157 || end > bytes.length)
                throw Error('Invalid RIFF/WAVE');
            let fmt, data, size, fact;
            for (let i = 12; i + 8 <= end;) {
                const n = u32(i + 4), p = i + 8;
                if (p + n > end) throw Error('Truncated WAV chunk');
                switch (u32(i)) {
                    case 0x20746d66: if (n >= 16) fmt = p; break;
                    case 0x74636166: if (n >= 4) fact = u32(p); break;
                    case 0x61746164: data = p; size = n; break;
                }
                i = p + n + (n & 1);
            }
            if (!fmt || !size) throw Error('Missing WAV format or data');
            const codec = u16(fmt), channels = u16(fmt+2), rate = u32(fmt+4);
            const block = u16(fmt+12), bits = u16(fmt+14);
            if (channels !== 1 && channels !== 2) throw Error('Unsupported channels');
            let frames;
            if (codec === 1 && bits === 16 && block === channels*2) {
                frames = Math.floor(size/block);
            } else if (codec === 17 && bits === 4 && block >= channels*8 && !(block % (channels*4))) {
                const count = n => n < channels*4 ? 0 : 1 + 8*(Math.floor(n/(channels*4))-1);
                frames = Math.floor(size/block)*count(block) + count(size % block);
                if (fact) frames = Math.min(frames, fact);
            } else throw Error('Unsupported WAV codec');
            if (!frames) throw Error('Empty WAV');
            return {bytes, channels, rate, frames, codec, block, data, size};
        }

        function decode({bytes, channels, rate, frames, codec, block, data, size}) {
            const buf = ctx.createBuffer(channels, frames, rate);
            const d = new DataView(bytes.buffer, bytes.byteOffset + data, size);
            const steps = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,
                50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,
                279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,
                1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,
                4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,
                13899,15289,16818,18500,20350,22385,24623,27086,29794,32767];
            const adjust = [-1,-1,-1,-1,2,4,6,8];
            for (let c = 0; c < channels; ++c) {
                const dst = buf.getChannelData(c);
                if (codec === 1) {
                    for (let i = 0; i < frames; ++i) dst[i] = d.getInt16(i*block+c*2,true)/32768;
                    continue;
                }
                let i = 0;
                for (let b = 0; i < frames; b += block) {
                    let sample = d.getInt16(b+c*4,true), index = Math.min(88,d.getUint8(b+c*4+2));
                    dst[i++] = sample/32768;
                    // Four bytes per channel, low nibble first.
                    const end = Math.min(size,b+block);
                    for (let p = b+4*channels+c*4; p+4 <= end && i < frames; p += 4*channels) {
                        let word = d.getUint32(p,true);
                        for (let j = 0; j < 8 && i < frames; ++j, word >>>= 4) {
                            const step = steps[index], code = word & 7;
                            const delta = ((2*code+1)*step) >> 3;
                            sample = Math.max(-32768, Math.min(32767, sample + ((word & 8) ? -delta : delta)));
                            index = Math.max(0, Math.min(88,index+adjust[code]));
                            dst[i++] = sample/32768;
                        }
                    }
                }
            }
            return buf;
        }

        if (op === 'allocate_sample_handle' || op === 'open_stream') {
            if (handle !== 1) return 0;
            const id = m.next++;
            const voice = {loops:1, status:2, l:1, r:1};
            if (op === 'open_stream') {
                const parts = UTF8ToString(x).replaceAll(String.fromCharCode(92), '/').toLowerCase().split('/');
                const root = parts.indexOf('sounds');
                if (root < 0) throw Error('Not a SOUNDS path');
                let path = '/game';
                for (const part of parts.slice(root)) {
                    if (!part || part === '.' || part === '..') throw Error('Invalid sound path');
                    const entry = FS.readdir(path).find(e => e.toLowerCase() === part);
                    if (!entry) throw Error('Missing sound: ' + part);
                    path += '/' + entry;
                }
                // Return the handle immediately. The guest can start, pause or
                // close it while the stream is still downloading or decoding.
                voice.loading = Module.loadAsset(path, true).then(async () => {
                    if (voices.get(id) !== voice || Module['dotcAudio'] !== m) return;
                    const bytes = FS.readFile(path);
                    voice.buffer = bytes[0] === 82 ? decode(wave(bytes)) : await ctx.decodeAudioData(bytes.buffer);
                    voice.loading = null;
                    if (voice.status === 4 && voices.get(id) === voice && Module['dotcAudio'] === m)
                        voice.play(voice.offset);
                }).catch(e => {
                    voice.loading = null;
                    voice.status = 2;
                    console.warn('Could not play', path, e);
                });
            }
            voices.set(id, voice);
            return id;
        }
        const v = voices.get(handle);
        if (!v) return 0;
        function stop() {
            if (v.source) {
                v.source.onended = null;
                v.source.stop();
                v.source.disconnect();
                v.merge.disconnect();
                v.source = v.merge = v.gains = null;
            }
            v.status = 2;
        }
        function play(offset) {
            stop();
            if (v.loading) {
                v.offset = offset;
                v.play = play;
                v.status = 4;
                return;
            }
            const buffer = v.buffer;
            if (!buffer) return;
            const source = ctx.createBufferSource();
            source.buffer = buffer;
            source.loop = v.loops !== 1;
            const split = ctx.createChannelSplitter(buffer.numberOfChannels);
            const merge = ctx.createChannelMerger(2);
            source.connect(split);
            v.gains = [v.l,v.r].map((level,c) => {
                const gain = ctx.createGain();
                gain.gain.value = level;
                split.connect(gain,c % buffer.numberOfChannels);
                gain.connect(merge,0,c);
                return gain;
            });
            merge.connect(master);
            v.source = source;
            v.merge = merge;
            source.onended = () => { if (v.source === source) stop(); };
            v.started = ctx.currentTime - offset;
            if (v.loops) source.start(0,offset % buffer.duration,v.loops*buffer.duration-offset);
            else source.start(0,offset % buffer.duration);
            v.status = 4;
        }
        switch (op) {
            case 'init_sample':
                stop();
                voices.set(handle,{loops:1,status:2,l:1,r:1});
                break;
            case 'set_sample_file':
                stop();
                v.buffer = null;
                v.buffer = decode(wave(HEAPU8.subarray(x)));
                return 1;
            case 'set_sample_volume_levels': case 'set_stream_volume_levels':
                v.l = left; v.r = right;
                if (v.gains) {
                    v.gains[0].gain.value = left;
                    v.gains[1].gain.value = right;
                }
                break;
            case 'set_sample_loop_count': case 'set_stream_loop_count': v.loops = x; break;
            case 'start_sample': case 'start_stream': play(0); break;
            case 'pause_stream': case 'stop_sample': case 'resume_sample':
                if (op === 'stop_sample' || (op === 'pause_stream' && x)) {
                    if (v.status === 4) {
                        if (v.source) v.offset = ctx.currentTime - v.started;
                        stop();
                        v.status = 8;
                    }
                } else if (v.status === 8) play(v.offset);
                break;
            case 'sample_status': case 'stream_status': return v.status;
            case 'end_sample': stop(); break;
            case 'close_stream': stop(); voices.delete(handle); break;
        }
    } catch (e) {
        stringToUTF8(String(e),message,256);
    }
    return 0;
});

static float level(uint32_t value) {
    float f;
    memcpy(&f, &value, sizeof f);
    return f;
}

EM_ASYNC_JS(void, play_movie, (const char *path), {
    try {
        await Module['robinPlayMovie']?.(UTF8ToString(path));
    } catch (error) {
        console.warn('Skipping movie:', error);
    }
});

int media_call(const char *name, uint32_t *a, uint32_t *out) {
    static const char *const imports[] = {
        "_AIL_startup@0", "_AIL_shutdown@0", "_AIL_open_digital_driver@16",
        "_AIL_allocate_sample_handle@4", "_AIL_set_digital_master_volume_level@8",
        "_AIL_init_sample@4", "_AIL_set_sample_file@12", "_AIL_set_sample_volume_levels@12",
        "_AIL_set_sample_loop_count@8", "_AIL_start_sample@4", "_AIL_stop_sample@4",
        "_AIL_resume_sample@4", "_AIL_end_sample@4", "_AIL_sample_status@4",
        "_AIL_open_stream@12", "_AIL_close_stream@4", "_AIL_set_stream_loop_count@8",
        "_AIL_start_stream@4", "_AIL_pause_stream@8", "_AIL_set_stream_volume_levels@12",
        "_AIL_stream_status@4",
    };
    for (unsigned i = 0; i < sizeof imports / sizeof *imports; ++i) {
        if (strcmp(name, imports[i])) continue;
        int count = atoi(strchr(name, '@') + 1) / 4;
        uint32_t x = count >= 2 ? a[1] : 0;
        *out = miles(name + 5, count ? a[0] : 0, x, level(x), count >= 3 ? level(a[2]) : 0, error);
        return count;
    }
    if (!strcmp(name, "_AIL_last_error@0")) {
        *out = (uintptr_t)error;
        return 0;
    }
    // No redistributable directory or 3D provider. Raw double buffering is
    // used only after a successful DivX open, never by the WAV player.
    static const char *const unsupported[] = {
        "_AIL_set_redist_directory@4", "_AIL_resume_3D_sample@4", "_AIL_stop_3D_sample@4",
        "_AIL_end_3D_sample@4", "_AIL_3D_sample_status@4", "_AIL_sample_position@4",
        "_AIL_set_sample_type@12", "_AIL_set_sample_playback_rate@8",
        "_AIL_register_EOB_callback@8", "_AIL_sample_buffer_ready@4", "_AIL_load_sample_buffer@16",
    };
    for (unsigned i = 0; i < sizeof unsupported / sizeof *unsupported; ++i) {
        if (strcmp(name, unsupported[i])) continue;
        *out = !strcmp(name,"_AIL_sample_buffer_ready@4") ? UINT32_MAX : 0;
        return atoi(strchr(name, '@') + 1) / 4;
    }
    // cdecl. At 0x4aed66 a null movie skips decoder and audio setup.
    if (!strcmp(name, "OpenDivxFile")) {
        play_movie((const char *)(uintptr_t)a[0]);
        *out = 0;
        return 0;
    }
    static const char *const movies[] = {
        "DivxNextAudioChunk", "DivxGetSDKVersion", "CloseDivxFile", "DivxNextFrame",
        "DivxGotoFrame", "DivxGetLastError", "DivxFormatErrorMessage", "DivxDoFrame",
        "DivxSetNumAudVidBuffers", "DivxGetContentInfo", "DivxSetVideoBuffer",
        "DivxSetOutputVideoFormat", "DivxModeSet", "DivxProfile", "DivxSetCallBackFn", "DivxSetAudioBuffer",
    };
    for (unsigned i = 0; i < sizeof movies / sizeof *movies; ++i) {
        if (strcmp(name, movies[i])) continue;
        *out = !strcmp(name,"DivxGetSDKVersion") ? 0 : UINT32_MAX;
        return 0;
    }
    return -1;
}
