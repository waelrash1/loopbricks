import { useCallback, useEffect, useRef, useState } from "react";
import type { Model } from "@/data/molecules";
import {
  DT,
  type History,
  type Vars,
  freshHistory,
  freshState,
  initParams,
  pushHistory,
  stepOnce,
} from "@/sim/engine";

// previous: the last run before a reset, kept so the chart can draw it dashed for comparison
// clipped: stocks the engine held at zero at some point in this run (an outflow asked for more than they held)
export type FrameCtx = { model: Model; state: Vars; rates: Vars; history: History; t: number; previous: History | null; clipped: string[] };
export type FrameCb = (ctx: FrameCtx) => void;

// Animation runs imperatively through refs + subscribers so we never re-render React at 60fps.
export function useSimulation(model: Model) {
  const [params, setParams] = useState<Vars>(() => initParams(model));
  // a new model's first render must not see the old model's params (the reset effect below runs after it)
  const [paramsFor, setParamsFor] = useState(model);
  if (paramsFor !== model) {
    setParamsFor(model);
    setParams(initParams(model));
  }
  const [running, setRunning] = useState(false);
  const [speed, setSpeed] = useState(6);
  const [stopTime, setStopTime] = useState(0); // 0 = run continuously

  const modelRef = useRef(model);
  modelRef.current = model;
  const stateRef = useRef<Vars>(freshState(model));
  const paramsRef = useRef<Vars>(params);
  const histRef = useRef<History>(freshHistory(model));
  const prevRef = useRef<History | null>(null);
  const clipRef = useRef<string[]>([]);
  const tRef = useRef(0);
  const runningRef = useRef(false);
  const speedRef = useRef(6);
  const stopRef = useRef(0);
  const subs = useRef<Set<FrameCb>>(new Set());

  useEffect(() => {
    paramsRef.current = params;
  }, [params]);
  useEffect(() => {
    runningRef.current = running;
  }, [running]);
  useEffect(() => {
    speedRef.current = speed;
  }, [speed]);
  useEffect(() => {
    stopRef.current = stopTime;
  }, [stopTime]);

  const frameCtx = useCallback(
    (rates?: Vars): FrameCtx => ({
      model: modelRef.current,
      state: stateRef.current,
      rates: rates ?? modelRef.current.rates(stateRef.current, paramsRef.current),
      history: histRef.current,
      t: tRef.current,
      previous: prevRef.current,
      clipped: clipRef.current,
    }),
    []
  );
  const emit = useCallback(
    (rates?: Vars) => {
      const ctx = frameCtx(rates);
      subs.current.forEach((fn) => fn(ctx));
    },
    [frameCtx]
  );

  // a new listener gets the current frame straight away, so it can draw a run that has already stopped
  const subscribe = useCallback(
    (fn: FrameCb) => {
      subs.current.add(fn);
      // children subscribe before the model-change reset below has run; only send a frame that matches the model
      if (modelRef.current.stocks.every((st) => st.id in stateRef.current)) fn(frameCtx());
      return () => subs.current.delete(fn);
    },
    [frameCtx]
  );

  const advance = useCallback(() => {
    const r = stepOnce(modelRef.current, stateRef.current, paramsRef.current, DT);
    stateRef.current = r.state;
    tRef.current += DT;
    const fresh = r.clipped.filter((id) => !clipRef.current.includes(id));
    if (fresh.length) clipRef.current = [...clipRef.current, ...fresh];
    return r.rates;
  }, []);

  // reset everything when the model changes (and on mount → first paint)
  useEffect(() => {
    stateRef.current = freshState(model);
    clipRef.current = [];
    paramsRef.current = initParams(model);
    histRef.current = freshHistory(model);
    prevRef.current = null; // a different model's run is not comparable
    tRef.current = 0;
    pushHistory(histRef.current, model, stateRef.current, 0);
    setParams(paramsRef.current);
    setRunning(false);
    emit();
  }, [model, emit]);

  // redraw on param change even while paused (pipe widths depend on params)
  useEffect(() => {
    if (!runningRef.current) emit();
  }, [params, emit]);

  // single rAF loop for the component's lifetime
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      if (runningRef.current) {
        let rates: Vars | undefined;
        const m = modelRef.current;
        for (let i = 0; i < speedRef.current; i++) rates = advance();
        pushHistory(histRef.current, m, stateRef.current, tRef.current);
        emit(rates);
        if (stopRef.current > 0 && tRef.current >= stopRef.current) setRunning(false);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [emit, advance]);

  const applyParams = useCallback(
    (obj: Vars) => {
      paramsRef.current = { ...paramsRef.current, ...obj }; // so a reset() straight after starts from these settings
      setParams((prev) => ({ ...prev, ...obj }));
      // before the run starts, starting values and derived series that depend on the settings follow them
      const m = modelRef.current;
      if ((m.initFrom || m.stocks.some((s) => s.derived)) && tRef.current === 0 && !runningRef.current) {
        stateRef.current = freshState(m, paramsRef.current);
        histRef.current = freshHistory(m);
        pushHistory(histRef.current, m, stateRef.current, 0);
        emit();
      }
    },
    [emit]
  );
  const setParam = useCallback((id: string, v: number) => applyParams({ [id]: v }), [applyParams]);
  const pulse = useCallback(() => {
    const m = modelRef.current;
    const st = m.stocks.find((s) => !s.derived)!;
    stateRef.current = { ...stateRef.current, [st.id]: stateRef.current[st.id] + st.scale * 0.5 };
    pushHistory(histRef.current, m, stateRef.current, tRef.current);
    emit();
  }, [emit]);
  const toggle = useCallback(() => setRunning((r) => !r), []);
  const play = useCallback(() => setRunning(true), []);
  const step = useCallback(() => {
    const rates = advance();
    pushHistory(histRef.current, modelRef.current, stateRef.current, tRef.current);
    emit(rates);
  }, [emit, advance]);
  const reset = useCallback(() => {
    const m = modelRef.current;
    if (histRef.current.times.length > 2) prevRef.current = histRef.current;
    stateRef.current = freshState(m, paramsRef.current);
    histRef.current = freshHistory(m);
    clipRef.current = [];
    tRef.current = 0;
    pushHistory(histRef.current, m, stateRef.current, 0);
    setRunning(false);
    emit();
  }, [emit]);

  const clearPrevious = useCallback(() => {
    prevRef.current = null;
    emit();
  }, [emit]);

  return { clearPrevious, params, setParam, applyParams, pulse, running, toggle, play, reset, step, speed, setSpeed, stopTime, setStopTime, subscribe };
}
