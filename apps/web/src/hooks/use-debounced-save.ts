import { useEffect, useRef, useState } from 'react';

/**
 * Autosave a field `delay` ms after the last keystroke (A-OVERLAY-LIFECYCLE). A pending edit is flushed when the
 * editor unmounts (tab switch, "Review & publish"), so typing is never lost. Nothing is saved while `value` equals
 * `original` (the server's value).
 */
export function useDebouncedSave(value: string, original: string, delay: number, save: (v: string) => void) {
  const pending = useRef<string | null>(null);
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  });
  useEffect(() => {
    if (value === original) {
      pending.current = null;
      return;
    }
    pending.current = value;
    const t = setTimeout(() => {
      pending.current = null;
      saveRef.current(value);
    }, delay);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  useEffect(
    () => () => {
      if (pending.current !== null) saveRef.current(pending.current);
    },
    [],
  );
}

/**
 * Local form state that follows the server value (a publish, a revert, an edit in the YAML editor or by someone
 * else): adopted when the field is not being edited (local = the previous server value), kept while it is.
 */
export function useServerState<T>(server: T): [T, (v: T) => void] {
  const [v, setV] = useState(server);
  const last = useRef(server);
  const key = JSON.stringify(server);
  useEffect(() => {
    const prev = last.current;
    last.current = server;
    setV((cur) => (JSON.stringify(cur) === JSON.stringify(prev) ? server : cur));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return [v, setV];
}
