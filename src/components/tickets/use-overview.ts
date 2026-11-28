'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { OverviewState } from '../../lib/web-types.ts';

export const STATE_DEADLINE_MS = 8_000;

// The public page's session ended (expiry, sign-out elsewhere, new password): back to the sign-in screen, then here again
function signedOut(response: Response): boolean {
  if (response.status !== 401 || response.headers.get('x-everflow-login') !== 'required') return false;
  window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
  return true;
}

export function useOverview(initialState: OverviewState, initialEtag: string, token: string, initialNow = Date.now()) {
  const [state, setState] = useState(initialState);
  const [now, setNow] = useState(initialNow);
  const [unreachable, setUnreachable] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const etag = useRef(initialEtag);
  const mounted = useRef(true);
  const polling = useRef(false);
  const stale = useRef(false);
  const controllers = useRef(new Set<AbortController>());
  const submitting = useRef(new Set<string>());
  const action = useRef(token);

  const refresh = useCallback(async () => {
    if (polling.current || !mounted.current) return;
    polling.current = true;
    setNow(Date.now());
    const controller = new AbortController();
    controllers.current.add(controller);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        if (timer !== undefined) clearTimeout(timer);
        reject(new Error(timedOut ? 'State request deadline exceeded' : 'State request cancelled'));
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    timer = setTimeout(() => { timedOut = true; controller.abort(); }, STATE_DEADLINE_MS);
    try {
      const operation = (async () => {
        const response = await fetch('/api/state', { headers: { 'if-none-match': etag.current }, signal: controller.signal, cache: 'no-store' });
        const next = response.status === 200 ? await response.json() as OverviewState : null;
        return { response, next };
      })();
      const { response, next } = await Promise.race([operation, aborted]);
      if (!mounted.current || controller.signal.aborted) return;
      if (signedOut(response)) return;
      if (response.status === 403) { stale.current = true; if (mounted.current) setExpired(true); throw new Error('Local Host rejected'); }
      if (response.status !== 304) {
        if (!response.ok) throw new Error(`State request failed (${response.status})`);
        if (!next || typeof next.tickets_enabled !== 'boolean' || !next.groups || !Array.isArray(next.health) || !next.problems) throw new Error('Invalid state response');
        if (mounted.current) {
          setState(next);
          etag.current = response.headers.get('etag') ?? '';
        }
      }
      if (mounted.current) setUnreachable(null);
    } catch {
      if (mounted.current && (timedOut || !controller.signal.aborted)) setUnreachable((first) => first ?? new Date().toISOString());
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
      controllers.current.delete(controller);
      polling.current = false;
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const active = controllers.current;
    const timer = setInterval(() => { void refresh(); }, 10_000);
    return () => { mounted.current = false; clearInterval(timer); for (const controller of active) controller.abort(); active.clear(); };
  }, [refresh]);

  // A guarded POST with the page's action token. Every server start issues a new token, so a page left open across a
  // restart holds the old one: the guard rejects before any change, so the call is sent once more with the token of the
  // page as served now.
  const send = useCallback(async (path: string, input: Record<string, string | number | boolean | null>, signal: AbortSignal) => {
    const once = () => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-everflow-token': action.current },
      body: JSON.stringify(input), signal, credentials: 'same-origin', mode: 'same-origin', redirect: 'error' });
    let response = await once();
    if (signedOut(response)) throw new Error('Session ended, sign in again');
    if (response.status === 403) {
      const used = action.current, next = await currentToken(signal);
      if (next && next !== used) { action.current = next; response = await once(); }
    }
    if (response.status === 403) { stale.current = true; if (mounted.current) setExpired(true); }
    return response;
  }, []);

  // quiet: a call that changes nothing on the board (opening a chat) leaves the notice and the state as they are
  const post = useCallback(async (key: string, path: string, input: Record<string, string | number | boolean | null> = {}, quiet = false) => {
    if (stale.current) throw new Error('Reload page before submitting again.');
    if (submitting.current.has(key)) throw new Error('Action already submitting');
    const controller = new AbortController();
    controllers.current.add(controller);
    submitting.current.add(key);
    setPending(new Set(submitting.current));
    setErrors((previous) => { const next = { ...previous }; delete next[key]; return next; });
    try {
      const response = await send(path, input, controller.signal);
      if (!response.ok) throw new Error(await failureMessage(response));
      const result = await response.json() as { ticket?: number; job?: number; conversation?: number; input?: string; setting?: string; call?: string };
      const committed = result.ticket ?? result.job ?? result.conversation;
      if (typeof result.input !== 'string' && typeof result.setting !== 'string' && typeof result.call !== 'string' && (!Number.isSafeInteger(committed) || (committed ?? 0) <= 0)) throw new Error('Invalid committed action response');
      if (mounted.current && !quiet) { setNotice('Local action saved.'); void refresh(); }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Local action failed';
      if (mounted.current && !controller.signal.aborted) setErrors((previous) => ({ ...previous, [key]: message }));
      throw error;
    } finally {
      controllers.current.delete(controller);
      submitting.current.delete(key);
      if (mounted.current) setPending(new Set(submitting.current));
    }
  }, [refresh, send]);

  // A read through the guarded POST routes whose answer the caller takes as it is (the chat's files): no pending state,
  // no notice, the error message of a refused call thrown
  const request = useCallback(async (path: string, input: Record<string, string | number | boolean | null> = {}, signal?: AbortSignal) => {
    if (stale.current) throw new Error('Reload page before submitting again.');
    const response = await send(path, input, signal ?? new AbortController().signal);
    if (!response.ok) throw new Error(await failureMessage(response));
    return response;
  }, [send]);

  return { state, now, unreachable, expired, pending, errors, notice, post, request, refresh };
}

async function failureMessage(response: Response): Promise<string> {
  const failure = await response.json().catch(() => null) as { error?: { message?: unknown } } | null;
  return typeof failure?.error?.message === 'string' ? failure.error.message : `Action failed (${response.status})`;
}

// The token in the page the server renders now; only same-origin script can read it.
async function currentToken(signal: AbortSignal): Promise<string | null> {
  try {
    const response = await fetch('/', { signal, cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error' });
    if (!response.ok) return null;
    return /<meta[^>]*\sname="everflow-token"[^>]*\scontent="([0-9a-f]{64})"/.exec(await response.text())?.[1] ?? null;
  } catch { return null; }
}

// Tab title carries the count of tickets waiting on Antonio; a chime plays when it grows.
export function useAttention(count: number) {
  const previous = useRef(count);
  const audio = useRef<AudioContext | null>(null);

  useEffect(() => {
    // Browsers keep audio suspended until the page gets a gesture
    const unlock = () => { void sound(audio)?.resume(); };
    document.addEventListener('pointerdown', unlock);
    document.addEventListener('keydown', unlock);
    return () => { document.removeEventListener('pointerdown', unlock); document.removeEventListener('keydown', unlock); };
  }, []);

  useEffect(() => {
    document.title = count > 0 ? `(${count}) Everflow` : 'Everflow';
    if (count > previous.current) chime(sound(audio));
    previous.current = count;
  }, [count]);
}

function sound(audio: { current: AudioContext | null }): AudioContext | null {
  if (typeof AudioContext === 'undefined') return null;
  return audio.current ??= new AudioContext();
}

function chime(context: AudioContext | null) {
  if (!context) return;
  void context.resume();
  const start = context.currentTime;
  [880, 1320].forEach((frequency, index) => {
    const at = start + index * 0.15;
    const tone = context.createOscillator();
    const gain = context.createGain();
    tone.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.2, at + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.4);
    tone.connect(gain).connect(context.destination);
    tone.start(at);
    tone.stop(at + 0.45);
  });
}
