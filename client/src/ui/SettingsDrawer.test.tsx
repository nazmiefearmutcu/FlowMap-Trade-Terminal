import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetDrawingsForTest } from '../drawings/store';
import { resetIndicatorStoreForTest, toggleIndicatorPicker } from '../indicators/store';
import { setLocale, t } from '../i18n';
import { getTimeZonePref, setTimeZonePref } from '../i18n/format';
import { isSingleKeyShortcutsEnabled, setSingleKeyShortcutsEnabled } from '../input/shortcutPrefs';
import { setTheme, THEME_IDS } from '../theme';
import { useFlowMapStore } from '../state/store';
import { IndicatorPicker } from './IndicatorPicker';
import { closeOnboarding, isOnboardingOpen } from './OnboardingCard';
import { KEYSHEET } from './keysheet';
import { pushOverlay } from './overlayStack';
import { SettingsDrawer } from './SettingsDrawer';
import { DEFAULT_SETTINGS, type FlowMapSettings } from './settings';
import { isBareKeyRow } from './SettingsDrawerKeys';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ container: HTMLElement; root: Root }> = [];

function settings(over: Partial<FlowMapSettings> = {}): FlowMapSettings {
  return { ...DEFAULT_SETTINGS, overlays: { ...DEFAULT_SETTINGS.overlays }, ...over };
}

/** Settings with the alert-sound flag set to the given value. */
function withAlertSound(alertSound: boolean): FlowMapSettings {
  return { ...settings(), alertSound };
}

function render(node: JSX.Element): { container: HTMLElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root!: Root;
  act(() => {
    root = createRoot(container);
    root.render(node);
  });
  const handle = { container, root };
  mounted.push(handle);
  return handle;
}

function click(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

afterEach(() => {
  while (mounted.length > 0) {
    const { container, root } = mounted.pop()!;
    act(() => root.unmount());
    container.remove();
  }
  useFlowMapStore.setState({ capability: null });
});

describe('SettingsDrawer switches', () => {
  it('renders Follow / Right-rail as focusable role=switch buttons that announce state', () => {
    const { container } = render(
      <SettingsDrawer settings={settings({ follow: true, railVisible: false })} onChange={() => {}} onClose={() => {}} />,
    );
    const follow = container.querySelector('[data-testid="toggle-follow"]')!;
    const rail = container.querySelector('[data-testid="toggle-rail"]')!;
    expect(follow.tagName).toBe('BUTTON');
    expect(follow.getAttribute('role')).toBe('switch');
    expect(follow.getAttribute('aria-checked')).toBe('true');
    expect(rail.getAttribute('role')).toBe('switch');
    expect(rail.getAttribute('aria-checked')).toBe('false');
  });

  it('toggling a switch flips the setting via onChange', () => {
    const patches: Array<Partial<FlowMapSettings>> = [];
    const { container } = render(
      <SettingsDrawer settings={settings({ follow: true })} onChange={(p) => patches.push(p)} onClose={() => {}} />,
    );
    click(container.querySelector('[data-testid="toggle-follow"]')!);
    expect(patches).toEqual([{ follow: false }]);
  });
});

describe('SettingsDrawer focus management', () => {
  it('is aria-modal and moves focus to the close button on open', () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const { container } = render(
      <SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />,
    );
    const aside = container.querySelector('[data-testid="settings-drawer"]')!;
    expect(aside.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(container.querySelector('[data-testid="settings-close"]'));
    opener.remove();
  });

  it('restores focus to the opener on close', () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const handle = render(
      <SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />,
    );
    act(() => handle.root.unmount());
    handle.container.remove();
    mounted.pop();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});

describe('SettingsDrawer range accessibility', () => {
  it('labels each range and mirrors the readout in aria-valuetext', () => {
    const { container } = render(
      <SettingsDrawer
        settings={settings({ normPercentile: 95, tickGrouping: 3, bubbleMinSize: 0 })}
        onChange={() => {}}
        onClose={() => {}}
      />,
    );
    const norm = container.querySelector('[data-testid="setting-normPercentile"]')!;
    const tick = container.querySelector('[data-testid="setting-tickGrouping"]')!;
    const bubble = container.querySelector('[data-testid="setting-bubble"]')!;
    const tickNotches = container.querySelectorAll('[data-testid^="tickGrouping-"]');
    expect(tickNotches.length).toBe(3);
    // i18n pass (docs/i18n-migration.md): the aria label moved onto the shared
    // settings.normalization key (EN text 'Normalization').
    expect(norm.getAttribute('aria-label')).toBe('Normalization');
    expect(norm.getAttribute('aria-valuetext')).toBe('p95');
    expect(tick.getAttribute('aria-label')).toBe('Tick grouping');
    expect(tick.getAttribute('aria-valuetext')).toBeNull();
    expect(tick.parentElement!.textContent).toContain('at least 4 rows / cell');
    // 3 rounds to the 4-row level, so that notch is the selected one.
    expect(container.querySelector('[data-testid="tickGrouping-4"]')!.getAttribute('aria-pressed')).toBe('true');
    expect(bubble.getAttribute('aria-label')).toBe('Bubble size threshold');
    expect(bubble.getAttribute('aria-valuetext')).toBe('all trades');
  });
});

describe('SettingsDrawer chart style', () => {
  it('renders Normal and Pixel as a two-option radio group, normal checked by default', () => {
    setLocale('en');
    const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
    const group = container.querySelector('[data-testid="setting-chartStyle"]');
    expect(group?.getAttribute('role')).toBe('radiogroup');
    const normal = container.querySelector('[data-testid="chartStyle-normal"]') as HTMLButtonElement;
    const pixel = container.querySelector('[data-testid="chartStyle-pixel"]') as HTMLButtonElement;
    expect(normal.textContent).toBe('Normal');
    expect(pixel.textContent).toBe('Pixel');
    expect(normal.getAttribute('aria-checked')).toBe('true');
    expect(pixel.getAttribute('aria-checked')).toBe('false');
  });

  it('emits a chartStyle patch when the user picks Pixel', () => {
    setLocale('en');
    const onChange = vi.fn();
    const { container } = render(<SettingsDrawer settings={settings()} onChange={onChange} onClose={() => {}} />);
    click(container.querySelector('[data-testid="chartStyle-pixel"]')!);
    expect(onChange).toHaveBeenCalledWith({ chartStyle: 'pixel' });
  });

  it('shows the Turkish labels under the Turkish locale', () => {
    setLocale('tr');
    try {
      const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
      expect(container.querySelector('[data-testid="chartStyle-pixel"]')?.textContent).toBe('Piksel');
      expect(container.querySelector('[data-testid="chartStyle-normal"]')?.textContent).toBe('Normal');
    } finally {
      setLocale('en');
    }
  });
});

describe('SettingsDrawer effective depth display controls', () => {
  it('explains and disables density-only controls in genuine Imbalance mode', () => {
    setLocale('en');
    useFlowMapStore.setState({ capability: { depth: 'L2' } as never });
    const { container } = render(<SettingsDrawer settings={settings({ depthChannel: 'imbalance' })} onChange={() => {}} onClose={() => {}} />);
    for (const id of ['setting-contrast', 'setting-normPercentile', 'setting-tolerance', 'colormap-theme']) {
      expect((container.querySelector(`[data-testid="${id}"]`) as HTMLInputElement).disabled).toBe(true);
    }
    expect(container.querySelector('[data-testid="setting-imbalance-hint"]')?.textContent).toContain('fixed signed scale');
    expect((container.querySelector('[data-testid="depthChannel-sum"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it('keeps density controls available and disallows invented channels for synthetic depth', () => {
    setLocale('en');
    useFlowMapStore.setState({ capability: { depth: 'SYNTH_PROFILE' } as never });
    const { container } = render(<SettingsDrawer settings={settings({ depthChannel: 'imbalance' })} onChange={() => {}} onClose={() => {}} />);
    expect((container.querySelector('[data-testid="setting-tolerance"]') as HTMLInputElement).disabled).toBe(false);
    for (const channel of ['bid', 'ask', 'imbalance']) {
      expect((container.querySelector(`[data-testid="depthChannel-${channel}"]`) as HTMLButtonElement).disabled).toBe(true);
    }
    expect(container.textContent).toContain('Synthetic depth uses Sum');
  });
});

describe('SettingsDrawer restore defaults', () => {
  it('emits a fresh deep copy of DEFAULT_SETTINGS only after a second, confirming click', () => {
    const patches: Array<Partial<FlowMapSettings>> = [];
    const { container } = render(
      <SettingsDrawer
        settings={settings({ colormap: 'classic', follow: false })}
        onChange={(p) => patches.push(p)}
        onClose={() => {}}
      />,
    );
    const restore = () => container.querySelector('[data-testid="settings-restore"]') as HTMLButtonElement;
    click(restore());
    // One stray click discards nothing; it arms the action and says so.
    expect(patches).toHaveLength(0);
    expect(restore().textContent).toBe('Click again to reset every setting');
    click(restore());
    expect(patches).toHaveLength(1);
    expect(patches[0]).toEqual(DEFAULT_SETTINGS);
    // deep copy — overlays object is not the module singleton
    expect((patches[0] as FlowMapSettings).overlays).not.toBe(DEFAULT_SETTINGS.overlays);
  });

  it('offers an undo that puts back the settings the reset discarded', () => {
    const patches: Array<Partial<FlowMapSettings>> = [];
    const previous = settings({ colormap: 'classic', follow: false });
    const { container } = render(
      <SettingsDrawer settings={previous} onChange={(p) => patches.push(p)} onClose={() => {}} />,
    );
    click(container.querySelector('[data-testid="settings-restore"]')!);
    click(container.querySelector('[data-testid="settings-restore"]')!);
    const undo = container.querySelector('[data-testid="settings-restore-undo"]') as HTMLButtonElement;
    expect(undo).not.toBeNull();
    click(undo);
    expect(patches).toHaveLength(2);
    expect(patches[1]).toMatchObject({ colormap: 'classic', follow: false });
    expect(container.querySelector('[data-testid="settings-restore-undo"]')).toBeNull();
  });
});

describe('SettingsDrawer big-trade threshold', () => {
  /** React-native value assignment (bypasses the tracked value setter). */
  function typeNumber(input: HTMLInputElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )!.set!;
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('supports fractional bubble quantities and restored values beyond the former slider range', () => {
    const patches: Array<Partial<FlowMapSettings>> = [];
    const { container } = render(<SettingsDrawer settings={settings({ bubbleMinSize: 5000 })} onChange={(p) => patches.push(p)} onClose={() => {}} />);
    const input = container.querySelector('[data-testid="setting-bubble"]') as HTMLInputElement;
    expect(input.type).toBe('number');
    expect(input.value).toBe('5000');
    expect(input.step).toBe('any');
    typeNumber(input, '0.001');
    expect(patches).toEqual([{ bubbleMinSize: 0.001 }]);
  });

  it('announces itself and emits a clamped bigTradeUsd patch on change', () => {
    const patches: Array<Partial<FlowMapSettings>> = [];
    const { container } = render(
      <SettingsDrawer settings={settings({ bigTradeUsd: 0 })} onChange={(p) => patches.push(p)} onClose={() => {}} />,
    );
    const num = container.querySelector('[data-testid="setting-bigTradeUsd"]') as HTMLInputElement;
    expect(num).not.toBeNull();
    expect(num.getAttribute('aria-label')).toBe('Big trade threshold (price × quantity, 0 = off)');

    typeNumber(num, '25000');
    expect(patches).toEqual([{ bigTradeUsd: 25000 }]);

    // An empty field is still being typed: it must not write 0 under the cursor.
    typeNumber(num, '');
    expect(patches).toHaveLength(1);
  });

  it('labels the value "off" at 0 and shows the notional once set (with the hint)', () => {
    const off = render(<SettingsDrawer settings={settings({ bigTradeUsd: 0 })} onChange={() => {}} onClose={() => {}} />);
    const offInput = off.container.querySelector('[data-testid="setting-bigTradeUsd"]')!;
    expect(offInput.parentElement!.textContent).toContain('off');
    expect(offInput.parentElement!.textContent).toContain('Highlights tape rows');

    const on = render(<SettingsDrawer settings={settings({ bigTradeUsd: 50000 })} onChange={() => {}} onClose={() => {}} />);
    const onInput = on.container.querySelector('[data-testid="setting-bigTradeUsd"]')!;
    expect(onInput.parentElement!.textContent).toContain('≥ $50,000');
  });
});

describe('SettingsDrawer sections', () => {
  it('labels the drawer sections', () => {
    const { container } = render(
      <SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />,
    );
    for (const id of ['section-display', 'section-trades', 'section-view', 'section-overlays']) {
      expect(container.querySelector(`[data-testid="${id}"]`)).not.toBeNull();
    }
  });
});

describe('SettingsDrawer depth channel', () => {
  it('renders a segmented control with the four channel modes, marking the active one', () => {
    const { container } = render(
      <SettingsDrawer settings={settings({ depthChannel: 'bid' })} onChange={() => {}} onClose={() => {}} />,
    );
    const group = container.querySelector('[data-testid="setting-depthChannel"]')!;
    const buttons = group.querySelectorAll('button');
    expect([...buttons].map((b) => b.textContent)).toEqual(['Sum', 'Bid', 'Ask', 'Imbalance']);
    expect(
      [...buttons].map((b) => b.getAttribute('aria-pressed')),
    ).toEqual(['false', 'true', 'false', 'false']);
  });

  it('emits a depthChannel patch on click and describes the active mode honestly', () => {
    const patches: Array<Partial<FlowMapSettings>> = [];
    const { container } = render(
      <SettingsDrawer
        settings={settings({ depthChannel: 'sum' })}
        onChange={(p) => patches.push(p)}
        onClose={() => {}}
      />,
    );
    click(container.querySelector('[data-testid="depthChannel-imbalance"]')!);
    expect(patches).toEqual([{ depthChannel: 'imbalance' }]);

    // The hint describes the ACTIVE mode; imbalance names both extremes.
    const hint = container.querySelector('[data-testid="setting-depthChannel"]')
      ?.parentElement?.textContent;
    expect(hint).toContain('Bid + ask intensity'); // sum hint on a default drawer
  });

  it('the imbalance hint keeps neutral, hue-independent wording', () => {
    const { container } = render(
      <SettingsDrawer settings={settings({ depthChannel: 'imbalance' })} onChange={() => {}} onClose={() => {}} />,
    );
    const text = container.querySelector('[data-testid="setting-depthChannel"]')
      ?.parentElement?.textContent ?? '';
    expect(text).toContain('bid-heavy');
    expect(text).toContain('ask-heavy');
  });
});

describe('SettingsDrawer colormap theme ramp', () => {
  it('offers Theme first, marks the active family, and emits it on click', () => {
    const patches: Array<Partial<FlowMapSettings>> = [];
    const { container } = render(
      <SettingsDrawer
        settings={settings({ colormap: 'theme' })}
        onChange={(p) => patches.push(p)}
        onClose={() => {}}
      />,
    );
    const group = container.querySelector('[data-testid="setting-colormap"]')!;
    expect([...group.querySelectorAll('button')].map((b) => b.getAttribute('data-testid'))).toEqual([
      'colormap-theme', 'colormap-flow', 'colormap-inferno', 'colormap-classic',
      'colormap-ice', 'colormap-viridis', 'colormap-cividis', 'colormap-mono',
    ]);
    expect(container.querySelector('[data-testid="colormap-theme"]')!.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(container.querySelector('[data-testid="colormap-flow"]')!.getAttribute('aria-pressed')).toBe(
      'false',
    );

    click(container.querySelector('[data-testid="colormap-theme"]')!);
    expect(patches).toEqual([{ colormap: 'theme' }]);

    click(container.querySelector('[data-testid="colormap-flow"]')!);
    expect(patches).toEqual([{ colormap: 'theme' }, { colormap: 'flow' }]);
  });
});

describe('SettingsDrawer appearance section', () => {
  afterEach(() => {
    setLocale('en');
    setTheme('midnight');
    resetDrawingsForTest();
    resetIndicatorStoreForTest();
    closeOnboarding();
  });

  it('lists the theme registry and pins a choice through setTheme', () => {
    const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
    const row = container.querySelector('[data-testid="setting-theme"]')!;
    for (const id of THEME_IDS) expect(row.querySelector(`[data-testid="theme-${id}"]`)).not.toBeNull();
    // the accessibility themes are pickable too
    expect(row.querySelector('[data-testid="theme-paper-deut"]')).not.toBeNull();
    expect(row.querySelector('[data-testid="theme-contrast"]')).not.toBeNull();
    expect(row.querySelector('[data-testid="theme-midnight"]')!.getAttribute('aria-pressed')).toBe('true');

    click(row.querySelector('[data-testid="theme-paper"]')!);
    expect(document.documentElement.dataset.theme).toBe('paper');
    expect(row.querySelector('[data-testid="theme-paper"]')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('switches the locale to TR and re-renders the drawer through t()', () => {
    const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
    expect(container.querySelector('[data-testid="locale-tr"]')).not.toBeNull();
    click(container.querySelector('[data-testid="locale-tr"]')!);
    expect(container.querySelector('[data-testid="section-overlays"]')!.textContent).toBe('Katmanlar');
    expect(container.querySelector('[data-testid="locale-tr"]')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('translates the drawer strings in TR (sections, toggle labels, hints)', () => {
    const { container } = render(
      <SettingsDrawer settings={settings({ hudVisible: false })} onChange={() => {}} onClose={() => {}} />,
    );
    // EN defaults stay byte-identical for the tests that pin them.
    expect(container.querySelector('[data-testid="section-appearance"]')!.textContent).toBe(
      'Appearance',
    );
    expect(container.querySelector('[data-testid="toggle-hud"]')!.textContent).toContain(
      'Perf HUD (H)',
    );
    expect(container.querySelector('[data-testid="section-keys"]')!.textContent).toBe('Keyboard');
    expect(container.querySelector('[data-testid="toggle-alert-sound"]')!.textContent).toContain(
      'Alert sound',
    );

    click(container.querySelector('[data-testid="locale-tr"]')!);
    expect(container.querySelector('[data-testid="section-appearance"]')!.textContent).toBe(
      'Görünüm',
    );
    expect(container.querySelector('[data-testid="section-trades"]')!.textContent).toBe('İşlemler');
    expect(container.querySelector('[data-testid="section-view"]')!.textContent).toBe('Bakış');
    expect(container.querySelector('[data-testid="section-keys"]')!.textContent).toBe('Klavye');
    expect(container.querySelector('[data-testid="toggle-hud"]')!.textContent).toContain(
      'Performans HUD',
    );
    expect(container.querySelector('[data-testid="toggle-follow"]')!.textContent).toContain(
      'Canlı kenarı takip et',
    );
    expect(container.querySelector('[data-testid="toggle-alert-sound"]')!.textContent).toContain(
      'Alarm sesi',
    );
    expect(container.querySelector('[data-testid="settings-restore"]')!.textContent).toBe(
      'Varsayılanlara dön',
    );
  });

  it('toggles the perf HUD through the settings patch', () => {
    const patches: Array<Partial<FlowMapSettings>> = [];
    const { container } = render(
      <SettingsDrawer settings={settings({ hudVisible: false })} onChange={(p) => patches.push(p)} onClose={() => {}} />,
    );
    click(container.querySelector('[data-testid="toggle-hud"]')!);
    expect(patches).toEqual([{ hudVisible: true }]);
  });

  it('toggles the draw toolbar and indicator picker through their stores', () => {
    const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
    const toolbar = container.querySelector('[data-testid="toggle-draw-toolbar"]')!;
    const picker = container.querySelector('[data-testid="toggle-indicator-picker"]')!;
    expect(toolbar.getAttribute('aria-checked')).toBe('false');
    expect(picker.getAttribute('aria-checked')).toBe('false');

    click(toolbar);
    click(picker);
    expect(toolbar.getAttribute('aria-checked')).toBe('true');
    expect(picker.getAttribute('aria-checked')).toBe('true');
  });

  it('re-opens the onboarding tour from the drawer', () => {
    const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
    expect(isOnboardingOpen()).toBe(false);
    click(container.querySelector('[data-testid="show-onboarding"]')!);
    expect(isOnboardingOpen()).toBe(true);
  });

  it('opens the About and legal dialog from the drawer when a handler is supplied', () => {
    const onOpenAbout = vi.fn();
    const { container } = render(
      <SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} onOpenAbout={onOpenAbout} />,
    );
    click(container.querySelector('[data-testid="open-about"]')!);
    expect(onOpenAbout).toHaveBeenCalledTimes(1);
  });

  it('hides the About entry when no handler is supplied', () => {
    const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
    expect(container.querySelector('[data-testid="open-about"]')).toBeNull();
  });

  it('names its groups in the active locale (no English-only aria labels)', () => {
    setLocale('tr');
    try {
      const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
      expect(container.querySelector('[data-testid="setting-theme"]')?.getAttribute('aria-label'))
        .toBe(t('settings.theme'));
      expect(container.querySelector('[data-testid="setting-priceBand"]')?.getAttribute('aria-label'))
        .toBe(t('settings.priceRange'));
      expect(container.querySelector('[data-testid="settings-drawer"]')?.getAttribute('aria-label'))
        .toBe(t('drawer.title'));
    } finally {
      setLocale('en');
    }
  });
});

describe('SettingsDrawer alert sound', () => {
  it('renders a role=switch row that defaults ON when the field is absent', () => {
    const { container } = render(
      <SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />,
    );
    const row = container.querySelector('[data-testid="section-alerts"]')!;
    expect(row.textContent).toBe('Alerts');
    const toggle = container.querySelector('[data-testid="toggle-alert-sound"]')!;
    expect(toggle.tagName).toBe('BUTTON');
    expect(toggle.getAttribute('role')).toBe('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.textContent).toContain('Alert sound');
  });

  it('flips the persisted alertSound field through the shared onChange', () => {
    const patches: Array<Partial<FlowMapSettings>> = [];
    const { container } = render(
      <SettingsDrawer
        settings={withAlertSound(false)}
        onChange={(p) => patches.push(p)}
        onClose={() => {}}
      />,
    );
    const toggle = container.querySelector('[data-testid="toggle-alert-sound"]')!;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    click(toggle);
    expect(patches).toEqual([{ alertSound: true }]);
  });
});

describe('SettingsDrawer escape ordering', () => {
  const esc = (): KeyboardEvent =>
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });

  it('an Escape already consumed by a React handler (defaultPrevented) never closes the drawer', () => {
    // The symbol palette closes itself inside its own React keydown handler and
    // preventDefaults the keystroke; by the time this window listener runs, the
    // palette's registry entry is already gone. Only the flag proves the
    // keystroke was consumed — otherwise the drawer would close a SECOND
    // surface on one Escape.
    let closes = 0;
    render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => { closes += 1; }} />);

    const consumed = esc();
    consumed.preventDefault();
    act(() => {
      window.dispatchEvent(consumed);
    });
    expect(closes).toBe(0);

    // A plain Escape (nothing consumed it, drawer is stack-top) still closes.
    act(() => {
      window.dispatchEvent(esc());
    });
    expect(closes).toBe(1);
  });

  it('defers to a later-pushed overlay (stack top) and takes Escape back when it pops', () => {
    let closes = 0;
    render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => { closes += 1; }} />);

    const off = pushOverlay('palette');
    act(() => {
      window.dispatchEvent(esc());
    });
    expect(closes).toBe(0); // the palette sits above the drawer

    off();
    act(() => {
      window.dispatchEvent(esc());
    });
    expect(closes).toBe(1);
  });
});

describe('SettingsDrawer time zone', () => {
  afterEach(() => {
    act(() => setTimeZonePref('local'));
  });

  it('renders Local, UTC and Exchange as a radio group bound to the zone preference', () => {
    setLocale('en');
    setTimeZonePref('utc');
    const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
    const group = container.querySelector('[data-testid="setting-timeZone"]');
    expect(group?.getAttribute('role')).toBe('radiogroup');
    const labels = ['local', 'utc', 'exchange'].map((p) => container.querySelector(`[data-testid="timeZone-${p}"]`) as HTMLButtonElement);
    expect(labels.map((b) => b.textContent)).toEqual(['Local', 'UTC', 'Exchange']);
    expect(labels.map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
  });

  it('applies the picked zone to the shared preference store', () => {
    setLocale('en');
    const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
    click(container.querySelector('[data-testid="timeZone-exchange"]')!);
    expect(getTimeZonePref()).toBe('exchange');
  });
});

describe('SettingsDrawer single-key shortcuts', () => {
  afterEach(() => {
    setSingleKeyShortcutsEnabled(true);
  });

  it('switches bare-key shortcuts off and on through a role=switch, shared with the key router', () => {
    const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
    const toggle = container.querySelector('[data-testid="toggle-single-keys"]')!;
    expect(toggle.getAttribute('role')).toBe('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).toContain(t('shortcuts.singleKeysHint'));
    click(toggle);
    expect(isSingleKeyShortcutsEnabled()).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    click(toggle);
    expect(isSingleKeyShortcutsEnabled()).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });
});

describe('SettingsDrawer colormap names', () => {
  it('names each colormap in the active locale instead of the English catalog label', () => {
    setLocale('tr');
    try {
      const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
      expect(container.querySelector('[data-testid="colormap-flow"] .appearance-choice__name')?.textContent).toContain('Akış');
      expect(container.querySelector('[data-testid="colormap-mono"] .appearance-choice__name')?.textContent).toContain('Tek renk');
    } finally {
      setLocale('en');
    }
  });
});

describe('SettingsDrawer single-key switch-off wording', () => {
  afterEach(() => {
    setSingleKeyShortcutsEnabled(true);
    resetIndicatorStoreForTest();
  });

  it('names no bare key on a label, and marks the bare reference rows off, while the switch is off', () => {
    setSingleKeyShortcutsEnabled(false);
    const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
    expect(container.querySelector('[data-testid="toggle-hud"]')!.textContent).toBe(t('settings.hudNoKey'));
    expect(container.querySelector('[data-testid="toggle-draw-toolbar"]')!.textContent).toBe(t('settings.drawToolbarNoKey'));
    expect(container.querySelector('[data-testid="toggle-indicator-picker"]')!.textContent).toBe(t('settings.indicatorPickerNoKey'));
    expect(container.textContent).toContain(t('shortcuts.singleKeysOffHint'));
    const off = [...container.querySelectorAll('[data-testid="keysheet-row-off"]')].map((row) => row.querySelector('kbd')!.textContent);
    expect(off).toEqual(KEYSHEET.filter((entry) => isBareKeyRow(entry.keys)).map((entry) => entry.keys));
    const escRow = [...container.querySelectorAll('.keysheet__row')].find((row) => row.querySelector('kbd')!.textContent === 'Esc');
    expect(escRow?.hasAttribute('data-testid')).toBe(false);
  });

  it('keeps the key names and marks no row while the switch is on', () => {
    const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
    expect(container.querySelector('[data-testid="toggle-hud"]')!.textContent).toBe(t('settings.hud'));
    expect(container.querySelector('[data-testid="toggle-indicator-picker"]')!.textContent).toBe(t('settings.indicatorPicker'));
    expect(container.textContent).toContain(t('shortcuts.singleKeysHint'));
    expect(container.querySelectorAll('[data-testid="keysheet-row-off"]')).toHaveLength(0);
  });
});

describe('SettingsDrawer opens the indicator picker over the chart', () => {
  afterEach(() => {
    resetIndicatorStoreForTest();
  });

  it('closes itself and moves focus to the picker close button, which the scrim would hide', () => {
    const onClose = vi.fn();
    // A host that unmounts the drawer when it asks to close, as the app does.
    function Host(): JSX.Element {
      const [open, setOpen] = useState(true);
      return (
        <>
          <IndicatorPicker />
          {open && (
            <SettingsDrawer
              settings={settings()}
              onChange={() => {}}
              onClose={() => {
                onClose();
                setOpen(false);
              }}
            />
          )}
        </>
      );
    }
    render(<Host />);
    click(document.querySelector('[data-testid="toggle-indicator-picker"]')!);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="settings-drawer"]')).toBeNull();
    expect(document.querySelector('[data-testid="indi-close"]')).not.toBeNull();
    expect(document.activeElement).toBe(document.querySelector('[data-testid="indi-close"]'));
  });

  it('opens the picker from the switch once, and switching it off again leaves the drawer alone', () => {
    const onClose = vi.fn();
    render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={onClose} />);
    click(document.querySelector('[data-testid="toggle-indicator-picker"]')!);
    expect(onClose).toHaveBeenCalledTimes(1);
    onClose.mockClear();
    click(document.querySelector('[data-testid="toggle-indicator-picker"]')!);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('SettingsDrawer while the indicator picker is open', () => {
  afterEach(() => {
    resetIndicatorStoreForTest();
  });

  it('is not modal and lets Tab leave it, so the picker stays reachable', () => {
    const { container } = render(<SettingsDrawer settings={settings()} onChange={() => {}} onClose={() => {}} />);
    const aside = container.querySelector('[data-testid="settings-drawer"]')!;
    const buttons = aside.querySelectorAll<HTMLElement>('button');
    const last = buttons[buttons.length - 1];
    act(() => last.focus());
    const tab = (): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      act(() => {
        aside.dispatchEvent(event);
      });
      return event;
    };
    expect(tab().defaultPrevented).toBe(true);

    act(() => toggleIndicatorPicker());
    expect(aside.getAttribute('aria-modal')).toBe('false');
    act(() => last.focus());
    expect(tab().defaultPrevented).toBe(false);

    act(() => toggleIndicatorPicker());
    expect(aside.getAttribute('aria-modal')).toBe('true');
  });
});

describe('SettingsDrawer venue controls', () => {
  it('toggles top-bar venue badge visibility and switches active exchange via onSelectSymbol', () => {
    const patches: Array<Partial<FlowMapSettings>> = [];
    const selections: Array<[string, string]> = [];
    const { container } = render(
      <SettingsDrawer
        settings={settings({ showVenueBadge: false })}
        onChange={(p) => patches.push(p)}
        onClose={() => {}}
        activeMarket="binance-spot"
        activeSymbol="ETHUSDT"
        onSelectSymbol={(m, sym) => selections.push([m, sym])}
      />,
    );
    const toggle = container.querySelector('[data-testid="toggle-venue-badge"]')!;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    click(toggle);
    expect(patches).toEqual([{ showVenueBadge: true }]);

    const select = container.querySelector('[data-testid="setting-venue"]') as HTMLSelectElement;
    expect(select.value).toBe('binance-spot');
    const groups = [...select.querySelectorAll('optgroup')].map((g) => g.label);
    expect(groups).toEqual(['Crypto', 'Equity', 'Simulated']);
    act(() => {
      select.value = 'coinbase';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(selections).toEqual([['coinbase', 'ETHUSDT']]);
  });
});
