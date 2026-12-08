"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createBrowserSupabase } from "@/lib/supabase/client";

type Photos = { userId: string; shopId: string; photos: { product_id: string; version: string }[] };
type State = {
  scope: string;
  data: Photos | null;
  loading: boolean;
  error: boolean;
  denied: boolean;
  revision: number;
};

/** A scope is latched closed on recognized session/authorization changes until remount. */
export function usePhotoVersions(userId: string, shopId: string, ids: string) {
  const scope = JSON.stringify([userId, shopId]);
  const [state, setState] = useState<State>({
    scope,
    data: null,
    loading: Boolean(ids),
    error: false,
    denied: false,
    revision: 0,
  });
  const boundary = useRef({ scope, blocked: false });
  const reloadRef = useRef<() => void>(() => {});
  const photoErrorRef = useRef<() => void>(() => {});
  const errorsRef = useRef({ scope, seen: new Set<string>() });
  const reload = useCallback(() => reloadRef.current(), []);
  const photoError = useCallback(
    (product: string, version: string) => {
      if (errorsRef.current.scope !== scope) errorsRef.current = { scope, seen: new Set() };
      const key = JSON.stringify([product, version]);
      if (!errorsRef.current.seen.has(key)) {
        errorsRef.current.seen.add(key);
        photoErrorRef.current();
      }
    },
    [scope],
  );

  useEffect(() => {
    if (boundary.current.scope !== scope) boundary.current = { scope, blocked: false };
    const client = createBrowserSupabase();
    let active = true;
    let generation = 0;
    let inFlight = false;
    let queued = false;
    let lastStart = 0;
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    let delayed: ReturnType<typeof setTimeout> | undefined;
    const live = (g: number) => active && !boundary.current.blocked && generation === g;
    const deny = () => {
      if (!active) return;
      boundary.current.blocked = true;
      generation++;
      controller?.abort();
      setState((prev) => ({
        ...prev,
        scope,
        data: null,
        loading: false,
        error: true,
        denied: true,
      }));
    };
    const checkSession = async (g: number) => {
      const { data, error } = await client.auth.getSession();
      if (!live(g)) return false;
      if (error || !data.session || data.session.user.id !== userId) {
        deny();
        return false;
      }
      return true;
    };
    const subscription = client.auth.onAuthStateChange((_event, session) => {
      if (!session || session.user.id !== userId) deny();
    }).data.subscription;
    const schedule = (delay: number) => {
      if (!delayed)
        delayed = setTimeout(() => {
          delayed = undefined;
          refresh();
        }, delay);
    };
    setState((prev) => ({
      scope,
      data: prev.scope === scope && !boundary.current.blocked ? prev.data : null,
      loading: Boolean(ids) && !boundary.current.blocked,
      error: boundary.current.blocked,
      denied: boundary.current.blocked,
      revision: prev.scope === scope ? prev.revision : 0,
    }));
    const refresh = (force = false) => {
      if (!active || boundary.current.blocked || !ids || document.visibilityState !== "visible")
        return;
      if (inFlight) {
        if (force) queued = true;
        else schedule(5000);
        return;
      }
      if (!force && Date.now() - lastStart < 5000) {
        schedule(5000 - (Date.now() - lastStart));
        return;
      }
      if (delayed) clearTimeout(delayed);
      delayed = undefined;
      lastStart = Date.now();
      inFlight = true;
      controller = new AbortController();
      const signal = controller.signal;
      const g = generation;
      const timeout = setTimeout(() => controller?.abort(), 30000);
      setState((prev) => ({ ...prev, scope, loading: true }));
      void (async () => {
        try {
          if (!(await checkSession(g)) || !live(g)) return;
          const response = await fetch(
            `/api/products/photo-versions?ids=${encodeURIComponent(ids)}`,
            {
              credentials: "same-origin",
              cache: "no-store",
              signal,
            },
          );
          if (!live(g)) return;
          if (!response.ok) {
            if (response.status === 401 || response.status === 403) deny();
            else setState((prev) => ({ ...prev, error: true }));
            return;
          }
          const result: unknown = await response.json();
          if (!live(g)) return;
          if (
            !result ||
            typeof result !== "object" ||
            !Array.isArray((result as Photos).photos) ||
            !(result as Photos).photos.every(
              (p) => typeof p?.product_id === "string" && typeof p?.version === "string",
            )
          )
            throw new Error("Invalid photo versions");
          const batch = result as Photos;
          if (batch.userId !== userId || batch.shopId !== shopId) {
            deny();
            return;
          }
          if (!(await checkSession(g)) || !live(g)) return;
          // The batch may have been authorized before a same-user membership switch.
          const confirmation = await fetch("/api/products/photo-session", {
            credentials: "same-origin",
            cache: "no-store",
            signal,
          });
          if (!live(g)) return;
          if (!confirmation.ok) {
            if (confirmation.status === 401 || confirmation.status === 403) deny();
            else setState((prev) => ({ ...prev, error: true }));
            return;
          }
          const current: unknown = await confirmation.json();
          if (!live(g)) return;
          if (
            !current ||
            typeof current !== "object" ||
            (current as Photos).userId !== userId ||
            (current as Photos).shopId !== shopId
          ) {
            deny();
            return;
          }
          if (!(await checkSession(g)) || !live(g)) return;
          setState((prev) => ({
            ...prev,
            data: batch,
            error: false,
            denied: false,
            revision: prev.revision + 1,
          }));
        } catch {
          if (live(g)) setState((prev) => ({ ...prev, error: true }));
        } finally {
          clearTimeout(timeout);
          inFlight = false;
          if (live(g)) {
            setState((prev) => ({ ...prev, loading: false }));
            if (queued) {
              queued = false;
              refresh(true);
            }
          }
        }
      })();
    };
    const checkAndRefresh = () => {
      const g = generation;
      void checkSession(g)
        .then((ok) => {
          if (ok && live(g)) refresh();
        })
        .catch(() => {
          if (live(g)) deny();
        });
    };
    const startVisible = () => {
      if (timer) clearInterval(timer);
      if (delayed) clearTimeout(delayed);
      delayed = undefined;
      timer = undefined;
      if (document.visibilityState === "visible") {
        checkAndRefresh();
        timer = setInterval(() => refresh(), 60000);
      }
    };
    reloadRef.current = () => refresh(true);
    photoErrorRef.current = () => refresh();
    document.addEventListener("visibilitychange", startVisible);
    window.addEventListener("focus", checkAndRefresh);
    startVisible();
    return () => {
      active = false;
      generation++;
      controller?.abort();
      subscription.unsubscribe();
      if (timer) clearInterval(timer);
      if (delayed) clearTimeout(delayed);
      document.removeEventListener("visibilitychange", startVisible);
      window.removeEventListener("focus", checkAndRefresh);
      reloadRef.current = () => {};
      photoErrorRef.current = () => {};
    };
  }, [scope, userId, shopId, ids]);
  // Keep only overlapping IDs, and never expose a prior scope while effects settle.
  if (state.scope !== scope)
    return {
      data: null,
      loading: Boolean(ids),
      error: false,
      denied: false,
      revision: 0,
      reload,
      photoError,
    };
  const wanted = new Set(ids ? ids.split(",") : []);
  return {
    ...state,
    data: state.data
      ? { ...state.data, photos: state.data.photos.filter((p) => wanted.has(p.product_id)) }
      : null,
    reload,
    photoError,
  };
}
