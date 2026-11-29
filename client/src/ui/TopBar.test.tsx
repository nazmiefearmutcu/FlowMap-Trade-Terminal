import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setLocale, tFor } from '../i18n';
import { isSingleKeyShortcutsEnabled, setSingleKeyShortcutsEnabled } from '../input/shortcutPrefs';
import { useFlowMapStore } from '../state/store';
import { useIntelligenceStore } from '../state/intelligenceStore';
import { MsgType } from '../proto/types';
import type { SymbolSearchHandle } from './SymbolSearch';
import { TopBar } from './TopBar';
import { capabilityChipClass } from './symbols';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---- component rendering ----------------------------------------------------
const mounted: Array<{ container: HTMLElement; root: Root }> = [];

function render(node: JSX.Element): { container: HTMLElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root!: Root;
  act(() => {
    root = createRoot(container);
    root.render(node);
  });
  mounted.push({ container, root });
  return { container, root };
}

function noop() {
  /* no-op */
}

function topbar(
  streamClock: string | null = null,
  exportProps: {
    onExportPng?: () => void;
    exportNotice?: string | null;
    onDismissExportNotice?: () => void;
    onToggleIntel?: () => void;
    showVenueBadge?: boolean;
  } = {},
): JSX.Element {
  return (
    <TopBar
      ref={{ current: null } as unknown as React.Ref<SymbolSearchHandle>}
      onSelectSymbol={noop}
      onSetMode={noop}
      railVisible={false}
      onToggleRail={noop}
      onOpenSettings={noop}
      onToggleIntel={exportProps.onToggleIntel}
      onExportPng={exportProps.onExportPng ?? noop}
      exportNotice={exportProps.exportNotice ?? null}
      onDismissExportNotice={exportProps.onDismissExportNotice ?? noop}
      streamClock={streamClock}
      showVenueBadge={exportProps.showVenueBadge}
    />
  );
}

beforeEach(() => {
  useIntelligenceStore.setState(useIntelligenceStore.getInitialState(), true);
  useFlowMapStore.setState({
    capability: null,
    subscription: undefined,
    feedState: undefined,
    replayUnavailable: false,
    recordingDegraded: false,
  });
});

afterEach(() => {
  setLocale('en'); // the TR test flips the shell locale; reset for the rest
  for (const { container, root } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

describe('TopBar replay-unavailable badge', () => {
  it('says WHY the replay did not start when the server refused (close 1003)', () => {
    act(() =>
      useFlowMapStore.setState({
        capability: { replay: true, depth: 'L2', tape: 'tick' },
        subscription: { market: 'binance-spot', symbol: 'BTCUSDT', mode: 'live', band: 'deep' },
        replayUnavailable: true,
      }),
    );
    const { container } = render(topbar());
    const badge = container.querySelector('[data-testid="replay-unavailable"]');
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toContain('replay unavailable');
  });

  it('renders no badge in the normal flow', () => {
    act(() =>
      useFlowMapStore.setState({
        capability: { replay: true, depth: 'L2', tape: 'tick' },
        subscription: { market: 'binance-spot', symbol: 'BTCUSDT', mode: 'live', band: 'deep' },
        replayUnavailable: false,
      }),
    );
    const { container } = render(topbar());
    expect(container.querySelector('[data-testid="replay-unavailable"]')).toBeNull();
  });
});

describe('TopBar recording-degraded notice', () => {
  it('shows a stalled-recording chip whose hover explains the replay gap', () => {
    act(() => useFlowMapStore.setState({ recordingDegraded: true }));
    const { container } = render(topbar());
    const chip = container.querySelector('[data-testid="recording-stalled-chip"]');
    expect(chip?.textContent).toBe('recording stalled');
    expect(chip?.getAttribute('title')).toBe(tFor('en', 'banner.recordingDegraded'));
    // The app notice stack is the one live region for this state.
    expect(chip?.getAttribute('role')).toBeNull();
  });

  it('renders no chip while the recording is healthy', () => {
    const { container } = render(topbar());
    expect(container.querySelector('[data-testid="recording-stalled-chip"]')).toBeNull();
  });

  it('translates the stalled-recording chip in Turkish', () => {
    setLocale('tr');
    act(() => useFlowMapStore.setState({ recordingDegraded: true }));
    const { container } = render(topbar());
    expect(container.querySelector('[data-testid="recording-stalled-chip"]')?.textContent).toBe(
      tFor('tr', 'topbar.recordingStalled'),
    );
  });
});

describe('TopBar capability badges', () => {
  it('renders a neutral placeholder (not NO CAPS) while capability is null (pre-Hello)', () => {
    const { container } = render(topbar());
    const caps = container.querySelector('[data-testid="capability-badges"]')!;
    expect(caps.textContent).not.toContain('NO CAPS');
    expect(caps.querySelector('.cap--pending')).not.toBeNull();
  });

  it('renders NO CAPS only for a received-but-empty descriptor', () => {
    act(() => useFlowMapStore.setState({ capability: {} }));
    const { container } = render(topbar());
    const caps = container.querySelector('[data-testid="capability-badges"]')!;
    expect(caps.textContent).toContain('NO CAPS');
    expect(caps.querySelector('.cap--pending')).toBeNull();
  });

  it('routes a SYNTH depth descriptor to the amber chip', () => {
    act(() =>
      useFlowMapStore.setState({ capability: { depth: 'synth', tape: 'poll', trade_side: 'na' } }),
    );
    const { container } = render(topbar());
    const caps = container.querySelector('[data-testid="capability-badges"]')!;
    expect(caps.querySelector('.cap--synth')).not.toBeNull();
    expect(caps.querySelector('.cap--caution')).not.toBeNull();
  });

  it('badges a ccxt venue’s snapshot depth distinctly and explains it on hover', () => {
    act(() => useFlowMapStore.setState({ capability: { depth: 'L2-snapshot', tape: 'tick' } }));
    const { container } = render(topbar());
    const depth = container.querySelector('[data-testid="capability-badges"] .cap--depth')!;
    expect(depth.textContent).toBe('L2-SNAPSHOT');
    // Same accent as a real depth tier, plus the caution step-down.
    expect(depth.classList.contains('cap--caution')).toBe(true);
    expect(depth.getAttribute('title')).toContain('re-read');
  });

  it('gives ABSENT depth (finnhub `N/A`) its own tier, not the real-depth accent', () => {
    act(() =>
      useFlowMapStore.setState({ capability: { depth: 'N/A', tape: 'tick', trade_side: 'inferred' } }),
    );
    const { container } = render(topbar());
    const caps = container.querySelector('[data-testid="capability-badges"]')!;
    const depth = [...caps.querySelectorAll('.cap')].find((el) => el.textContent === 'N/A')!;
    expect(depth).toBeDefined();
    expect(depth.classList.contains('cap--depth')).toBe(false);
    expect(depth.classList.contains('cap--na')).toBe(true);
    expect(depth.getAttribute('title')).toContain('no depth');
  });

  // The top bar and the symbol palette must make the SAME fidelity claim for the
  // same string — one exported classifier, two surfaces. Rendering (not just
  // calling the helper) is what pins it: a re-introduced local copy fails here.
  it.each([
    ['L2', 'tick', 'exchange'],
    ['L2-snapshot', 'tick', 'exchange'],
    ['L1', 'tick', 'inferred'],
    ['SYNTH', 'poll', 'na'],
    ['SYNTH_PROFILE', 'poll', 'na'],
    ['N/A', 'tick', 'inferred'],
  ])('renders %s through the shared capabilityChipClass', (depth, tape, side) => {
    act(() => useFlowMapStore.setState({ capability: { depth, tape, trade_side: side } }));
    const { container } = render(topbar());
    const caps = container.querySelector('[data-testid="capability-badges"]')!;
    for (const el of caps.querySelectorAll('.cap')) {
      expect(el.className).toBe(capabilityChipClass(el.textContent ?? ''));
    }
  });
});

describe('TopBar venue chip (~106 venues — the asset class is no longer an address)', () => {
  it('hides the venue chip by default when showVenueBadge is omitted or false', () => {
    act(() =>
      useFlowMapStore.setState({ subscription: { market: 'binance-spot', symbol: 'ETHUSDT', mode: 'live', band: 'native' } }),
    );
    const { container } = render(topbar());
    expect(container.querySelector('[data-testid="venue"]')).toBeNull();
  });

  it('names the crypto venue actually subscribed, not just "Crypto"', () => {
    act(() =>
      useFlowMapStore.setState({ subscription: { market: 'binance-usdm', symbol: 'BTCUSDT', mode: 'live', band: 'native' } }),
    );
    const { container } = render(topbar(null, { showVenueBadge: true }));
    const venue = container.querySelector('[data-testid="venue"]')!;
    expect(venue.textContent).toContain('binance-usdm');
    expect(venue.textContent).toContain('BTCUSDT');
    // Still colour-coded by asset class.
    expect(venue.classList.contains('venue--crypto')).toBe(true);
    expect(venue.getAttribute('title')).toContain('Crypto');
    expect(venue.getAttribute('title')).not.toContain('crypto');
  });

  it('keeps the group word for equity and sim, where the group IS the venue', () => {
    act(() => useFlowMapStore.setState({ subscription: { market: 'equity', symbol: 'AAPL', mode: 'live', band: 'native' } }));
    const { container } = render(topbar(null, { showVenueBadge: true }));
    const venue = container.querySelector('[data-testid="venue"]')!;
    expect(venue.textContent).toContain('Equity');
    expect(venue.classList.contains('venue--equity')).toBe(true);
  });

  it('translates the group word in the venue tooltip (no raw internal group id in Turkish)', () => {
    act(() => setLocale('tr'));
    act(() =>
      useFlowMapStore.setState({ subscription: { market: 'binance-usdm', symbol: 'BTCUSDT', mode: 'live', band: 'native' } }),
    );
    const { container } = render(topbar(null, { showVenueBadge: true }));
    const title = container.querySelector('[data-testid="venue"]')!.getAttribute('title') ?? '';
    expect(title).toContain('Kripto');
    expect(title).not.toMatch(/\bcrypto\b/);
  });

  it('hides the Replay toggle unless the server advertises capability.replay', () => {
    // No capability (pre-Hello) → hidden: against a server that refuses
    // mode=replay the button would steer nothing.
    const a = render(topbar());
    expect(a.container.querySelector('[data-testid="mode-replay"]')).toBeNull();
    expect(a.container.querySelector('[data-testid="mode-live"]')).not.toBeNull();

    act(() => useFlowMapStore.setState({ capability: { depth: 'L2' } }));
    const b = render(topbar());
    expect(b.container.querySelector('[data-testid="mode-replay"]')).toBeNull();

    act(() => useFlowMapStore.setState({ capability: { depth: 'L2', replay: true } }));
    const c = render(topbar());
    expect(c.container.querySelector('[data-testid="mode-replay"]')).not.toBeNull();
  });

  it('defaults to the sim venue with no subscription', () => {
    const { container } = render(topbar(null, { showVenueBadge: true }));
    const venue = container.querySelector('[data-testid="venue"]')!;
    expect(venue.textContent).toContain('Sim');
    expect(venue.textContent).toContain('SIM-DEMO');
  });

  it('shows a persistent SIM · DEMO badge only while the simulated feed is the source', () => {
    const { container } = render(topbar());
    const badge = container.querySelector('[data-testid="sim-badge"]');
    expect(badge?.textContent).toBe('SIM · DEMO');
    expect(badge?.getAttribute('title')).toContain('Simulated fixtures');
    act(() => useFlowMapStore.setState({ subscription: { market: 'binance-spot', symbol: 'BTCUSDT', mode: 'live', band: 'native' } }));
    expect(container.querySelector('[data-testid="sim-badge"]')).toBeNull();
  });

  it('marks any feed that reports itself synthetic, with the SIM chip and the badge', () => {
    act(() => useFlowMapStore.setState({
      subscription: { market: 'binance-spot', symbol: 'BTCUSDT', mode: 'live', band: 'native' },
      capability: { depth: 'L2', tape: 'tick', synthetic: true },
    }));
    const { container } = render(topbar());
    expect(container.querySelector('[data-testid="sim-badge"]')).not.toBeNull();
    const chips = [...container.querySelectorAll('[data-testid="capability-badges"] .cap')].map((c) => c.textContent);
    expect(chips).toEqual(['L2', 'SIM', 'TAPE TICK']);
  });

  it('shows no SIM chip for a real feed', () => {
    act(() => useFlowMapStore.setState({
      subscription: { market: 'binance-spot', symbol: 'BTCUSDT', mode: 'live', band: 'native' },
      capability: { depth: 'L2', tape: 'tick' },
    }));
    const { container } = render(topbar());
    expect(container.querySelector('[data-testid="sim-badge"]')).toBeNull();
    const chips = [...container.querySelectorAll('[data-testid="capability-badges"] .cap')].map((c) => c.textContent);
    expect(chips).toEqual(['L2', 'TAPE TICK']);
  });
});

describe('TopBar clock + status a11y', () => {
  it('labels the wall zone and marks the stream row UTC', () => {
    act(() =>
      useFlowMapStore.setState({ subscription: { market: 'binance-usdm', symbol: 'BTCUSDT', mode: 'live', band: 'native' } }),
    );
    const { container } = render(topbar('12:00:00'));
    const clock = container.querySelector('[data-testid="clock"]')!;
    expect(clock.querySelector('.clock__zone')).not.toBeNull();
    expect(clock.querySelector('.clock__stream')!.textContent).toContain('UTC');
    expect(clock.getAttribute('aria-label')).toContain('UTC');
  });

  it('does NOT claim UTC for the sim session-relative stream clock', () => {
    act(() =>
      useFlowMapStore.setState({ subscription: { market: 'sim', symbol: 'SIM-DEMO', mode: 'live', band: 'native' } }),
    );
    const { container } = render(topbar('00:00:06'));
    const clock = container.querySelector('[data-testid="clock"]')!;
    expect(clock.querySelector('.clock__stream')!.textContent).not.toContain('UTC');
    expect(clock.getAttribute('aria-label')).toContain('session-relative');
  });

  it('renders a bare placeholder when there is no stream clock (no zone to claim)', () => {
    const { container } = render(topbar(null));
    const stream = container.querySelector('.clock__stream')!;
    expect(stream.textContent).toBe('—');
  });

  it('announces connection status to assistive tech', () => {
    act(() => useFlowMapStore.setState({ feedState: 'degraded' }));
    const { container } = render(topbar());
    const status = container.querySelector('[data-testid="conn-status"]')!;
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.getAttribute('aria-label')).toContain('Degraded feed');
  });
});

describe('TopBar settings button a11y', () => {
  it('marks the settings button as opening a dialog and uses a monochrome glyph', () => {
    const { container } = render(topbar());
    const btn = container.querySelector('[data-testid="settings-open"]')!;
    expect(btn.getAttribute('aria-haspopup')).toBe('dialog');
    // The color-emoji gear (bare U+2699) is gone; the text-presentation form carries U+FE0E.
    expect(btn.textContent).not.toContain('⚙️');
    expect(btn.textContent).toContain('︎');
  });
});

describe('TopBar PNG export', () => {
  it('exposes an Export PNG icon button that fires the shared export handler', () => {
    const onExportPng = vi.fn();
    const { container } = render(topbar(null, { onExportPng }));
    const btn = container.querySelector('[data-testid="export-png"]')!;
    expect(btn).not.toBeNull();
    // Honest naming for AT + a hover tooltip that names the shortcut.
    expect(btn.getAttribute('aria-label')).toBe('Export PNG');
    expect(btn.getAttribute('title')).toContain('PNG');
    act(() => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onExportPng).toHaveBeenCalledOnce();
  });

  it('names the bare E key only while single-key shortcuts are on', () => {
    const before = isSingleKeyShortcutsEnabled();
    try {
      setSingleKeyShortcutsEnabled(true);
      const on = render(topbar());
      expect(on.container.querySelector('[data-testid="export-png"]')?.getAttribute('title'))
        .toBe(tFor('en', 'topbar.exportPngHint'));
      expect(tFor('en', 'topbar.exportPngHint')).toContain('(E)');

      setSingleKeyShortcutsEnabled(false);
      const off = render(topbar());
      const title = off.container.querySelector('[data-testid="export-png"]')?.getAttribute('title') ?? '';
      expect(title).toBe(tFor('en', 'topbar.exportPngHintNoKey'));
      expect(title).not.toContain('(E)');
    } finally {
      setSingleKeyShortcutsEnabled(before);
    }
  });

  it('renders the refused-export notice and dismisses it (never a fake success)', () => {
    const onDismiss = vi.fn();
    const ok = render(topbar(null, { exportNotice: null }));
    expect(ok.container.querySelector('[data-testid="export-notice"]')).toBeNull();

    const bad = render(topbar(null, { exportNotice: 'PNG export unavailable', onDismissExportNotice: onDismiss }));
    const note = bad.container.querySelector('[data-testid="export-notice"]')!;
    expect(note).not.toBeNull();
    expect(note.getAttribute('role')).toBe('status');
    expect(note.textContent).toContain('PNG export unavailable');

    const close = note.querySelector('[data-testid="export-notice-close"]')!;
    act(() => {
      close.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});

describe('TopBar i18n shell', () => {
  it('switches the live/replay labels when the locale is TR, and back in EN', () => {
    const { container } = render(topbar());
    expect(container.querySelector('[data-testid="mode-live"]')!.textContent).toBe('Live');

    act(() => setLocale('tr'));
    expect(container.querySelector('[data-testid="mode-live"]')!.textContent).toBe('Canlı');
    expect(container.querySelector('[data-testid="mode-toggle"]')!.getAttribute('aria-label')).toBe(
      'canlı veya tekrar',
    );

    act(() => setLocale('en'));
    expect(container.querySelector('[data-testid="mode-live"]')!.textContent).toBe('Live');
  });

  it('translates the visible PNG / Rail / Settings / replay-unavailable strings in TR', () => {
    act(() =>
      useFlowMapStore.setState({
        subscription: { market: 'binance-spot', symbol: 'BTCUSDT', mode: 'live', band: 'deep' },
        replayUnavailable: true,
      }),
    );
    const { container } = render(topbar());
    // EN defaults first — byte-identical to the pre-i18n shell.
    expect(container.querySelector('[data-testid="export-png"]')!.textContent).toContain('PNG');
    expect(container.querySelector('[data-testid="rail-toggle"]')!.textContent).toBe('Rail');
    expect(container.querySelector('[data-testid="settings-open"]')!.textContent).toContain(
      'Settings',
    );
    expect(container.querySelector('[data-testid="replay-unavailable"]')!.textContent).toBe(
      'no recording — replay unavailable',
    );

    act(() => setLocale('tr'));
    expect(container.querySelector('[data-testid="rail-toggle"]')!.textContent).toBe('Şerit');
    expect(container.querySelector('[data-testid="settings-open"]')!.textContent).toContain(
      'Ayarlar',
    );
    expect(container.querySelector('[data-testid="replay-unavailable"]')!.textContent).toBe(
      'Kayıt yok — tekrar oynatma kullanılamıyor',
    );
  });

  it('renders institutional stress ticker and triggers onToggleIntel', () => {
    const onToggleIntel = vi.fn();
    const { container } = render(topbar(null, { onToggleIntel }));

    const ticker = container.querySelector('[data-testid="institutional-stress-ticker"]');
    expect(ticker).not.toBeNull();
    expect(ticker!.textContent).toContain('SOFR');
    expect(ticker!.textContent).toContain('HY OAS');
    expect(ticker!.textContent).toContain('10Y-2Y');
    expect(ticker!.textContent).toContain('UNAVAILABLE');
    expect(ticker!.textContent).not.toContain('0.00%');

    const intelBtn = container.querySelector('[data-testid="intel-toggle"]');
    expect(intelBtn).not.toBeNull();
    act(() => {
      intelBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onToggleIntel).toHaveBeenCalledTimes(1);
  });

  it('displays macro values only after a valid current-wire message arrives', () => {
    const { container } = render(topbar());
    act(() => useIntelligenceStore.getState().ingestMacro({ type: MsgType.MACRO_STRESS, ts_ns: 1n, sofr: 5.32, hy_spread: 3.42, yield_10y2y: -0.18, stress_score: 0.4, status: 'ELEVATED' }));
    const ticker = container.querySelector('[data-testid="institutional-stress-ticker"]');
    expect(ticker?.textContent).toContain('5.32%');
    expect(ticker?.textContent).toContain('342 bps');
    expect(ticker?.textContent).toContain('-0.18%');
    expect(ticker?.textContent).toContain('ELEVATED');
    expect(ticker?.textContent).not.toContain('UNAVAILABLE');
  });

  it('shows an UNKNOWN stress regime as the unavailable word, with no raw server token', () => {
    const { container } = render(topbar());
    act(() => useIntelligenceStore.getState().ingestMacro({ type: MsgType.MACRO_STRESS, ts_ns: 1n, sofr: 5.32, hy_spread: 3.42, yield_10y2y: -0.18, stress_score: 0, status: 'UNKNOWN' }));
    const badge = container.querySelector('.macro-ticker__badge');
    expect(badge?.textContent).toBe(tFor('en', 'topbar.unavailable'));
    expect(badge?.textContent).not.toContain('UNKNOWN');
    expect(badge?.getAttribute('title')).toBeNull();
  });
});

describe('TopBar SIM badge follows the server, not the market name', () => {
  it('shows no SIM badge for a keyless-equity replay, and shows SYNTH depth', () => {
    act(() =>
      useFlowMapStore.setState({
        subscription: { market: 'equity', symbol: 'AAPL', mode: 'replay', band: 'native' },
        capability: {
          playback: { speed: 1 },
          depth: 'SYNTH',
          depth_provenance: 'recorded-density',
          synthetic: false,
          tape: 'tick',
        },
      }),
    );
    const { container } = render(topbar());
    expect(container.querySelector('[data-testid="sim-badge"]')).toBeNull();
    const caps = container.querySelector('[data-testid="capability-badges"]')!;
    expect(caps.textContent).toContain('SYNTH');
    expect(caps.textContent).toContain('RECORDED DENSITY');
  });

  it('shows the SIM badge for a synthetic capability on any market', () => {
    act(() =>
      useFlowMapStore.setState({
        subscription: { market: 'equity', symbol: 'AAPL', mode: 'replay', band: 'native' },
        capability: { playback: { speed: 1 }, depth: 'SYNTH', synthetic: true, tape: 'tick' },
      }),
    );
    const { container } = render(topbar());
    expect(container.querySelector('[data-testid="sim-badge"]')).not.toBeNull();
  });

  it('falls back to the sim market only before the capability arrives', () => {
    act(() => useFlowMapStore.setState({ capability: null, subscription: { market: 'sim', symbol: 'SIM-DEMO', mode: 'live', band: 'native' } }));
    const { container } = render(topbar());
    expect(container.querySelector('[data-testid="sim-badge"]')).not.toBeNull();
  });
});

describe('TopBar option chain button', () => {
  function topbarWithOptions(onOpenOptions?: () => void): JSX.Element {
    return (
      <TopBar
        ref={{ current: null } as unknown as React.Ref<SymbolSearchHandle>}
        onSelectSymbol={noop}
        onSetMode={noop}
        railVisible={false}
        onToggleRail={noop}
        onOpenSettings={noop}
        onExportPng={noop}
        exportNotice={null}
        onDismissExportNotice={noop}
        streamClock={null}
        onOpenOptions={onOpenOptions}
      />
    );
  }

  const equity = { market: 'equity', symbol: 'AAPL', mode: 'live' as const, band: 'native' as const };

  it('is absent when the top bar is not given an options handler', () => {
    act(() => useFlowMapStore.setState({ subscription: equity }));
    const { container } = render(topbarWithOptions(undefined));
    expect(container.querySelector('[data-testid="options-open"]')).toBeNull();
  });

  it('is present for an equity subscription', () => {
    act(() => useFlowMapStore.setState({ subscription: equity }));
    const { container } = render(topbarWithOptions(noop));
    expect(container.querySelector('[data-testid="options-open"]')).not.toBeNull();
  });

  it('is present for a crypto subscription: the coin can have options on a crypto venue', () => {
    act(() => useFlowMapStore.setState({ subscription: { market: 'binance-usdm', symbol: 'BTCUSDT', mode: 'live', band: 'native' } }));
    const { container } = render(topbarWithOptions(noop));
    expect(container.querySelector('[data-testid="options-open"]')).not.toBeNull();
  });

  it('is absent on the default sim market (no subscription)', () => {
    const { container } = render(topbarWithOptions(noop));
    expect(container.querySelector('[data-testid="options-open"]')).toBeNull();
  });

  it('calls the handler when clicked', () => {
    act(() => useFlowMapStore.setState({ subscription: equity }));
    const onOpenOptions = vi.fn();
    const { container } = render(topbarWithOptions(onOpenOptions));
    const btn = container.querySelector('[data-testid="options-open"]')!;
    act(() => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenOptions).toHaveBeenCalledOnce();
  });

  it('is labelled Options in English and Opsiyon in Turkish', () => {
    act(() => useFlowMapStore.setState({ subscription: equity }));
    const { container } = render(topbarWithOptions(noop));
    expect(container.querySelector('[data-testid="options-open"]')!.textContent).toBe('Options');
    act(() => setLocale('tr'));
    expect(container.querySelector('[data-testid="options-open"]')!.textContent).toBe('Opsiyon');
  });

  it('marks itself as opening a dialog', () => {
    act(() => useFlowMapStore.setState({ subscription: equity }));
    const { container } = render(topbarWithOptions(noop));
    expect(container.querySelector('[data-testid="options-open"]')!.getAttribute('aria-haspopup')).toBe('dialog');
  });
});

describe('TopBar real order book link', () => {
  function bar(onSelectSymbol: (market: string, symbol: string) => void): JSX.Element {
    return (
      <TopBar
        ref={{ current: null } as unknown as React.Ref<SymbolSearchHandle>}
        onSelectSymbol={onSelectSymbol}
        onSetMode={noop}
        railVisible={false}
        onToggleRail={noop}
        onOpenSettings={noop}
        onExportPng={noop}
        exportNotice={null}
        onDismissExportNotice={noop}
        streamClock={null}
      />
    );
  }
  const forex = { market: 'forex', symbol: 'EURUSD', mode: 'live' as const, band: 'native' };

  afterEach(() => {
    act(() => useFlowMapStore.setState({ capability: null, subscription: null }));
  });

  it('is absent when the capability names no real book', () => {
    act(() => useFlowMapStore.setState({ subscription: forex, capability: { depth: 'SYNTH' } }));
    const { container } = render(bar(noop));
    expect(container.querySelector('[data-testid="real-book-link"]')).toBeNull();
  });

  it('names the venue and its instrument, says what it is, and opens it on a click', () => {
    act(() => useFlowMapStore.setState({
      subscription: forex,
      capability: { depth: 'SYNTH', real_book: { market: 'kraken', symbol: 'EUR/USD', kind: 'spot' } },
    }));
    const onSelect = vi.fn();
    const { container } = render(bar(onSelect));
    const link = container.querySelector<HTMLButtonElement>('[data-testid="real-book-link"]')!;
    expect(link.textContent).toBe('Book: kraken EUR/USD');
    expect(link.title).toContain("kraken:EUR/USD is that venue's own spot market");
    act(() => link.click());
    expect(onSelect).toHaveBeenCalledWith('kraken', 'EUR/USD');
  });

  it('reads in Turkish', () => {
    setLocale('tr');
    act(() => useFlowMapStore.setState({
      subscription: forex,
      capability: { depth: 'SYNTH', real_book: { market: 'binance-usdm', symbol: 'XAUUSDT', kind: 'perpetual' } },
    }));
    const { container } = render(bar(noop));
    const link = container.querySelector<HTMLButtonElement>('[data-testid="real-book-link"]')!;
    expect(link.textContent).toBe('Defter: binance-usdm XAUUSDT');
    expect(link.title).toContain('sürekli vadeli sözleşme');
    setLocale('en');
  });
});

