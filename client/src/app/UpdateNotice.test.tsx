import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UpdateNotice } from './UpdateNotice';

let node: HTMLDivElement;
let root: Root;
const invoke = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
  node = document.createElement('div');
  root = createRoot(node);
  act(() => root.render(<StrictMode><UpdateNotice /></StrictMode>));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
  invoke.mockReset();
});

describe('desktop update notice', () => {
  it('offers an update once and only installs on request', async () => {
    invoke.mockResolvedValueOnce('1.8.0').mockRejectedValueOnce(new Error('invalid signature'));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('check_update');
    expect(node.textContent).toContain('1.8.0');
    await act(async () => node.querySelector('button')?.click());
    expect(invoke).toHaveBeenLastCalledWith('install_update', { version: '1.8.0' });
    expect(node.textContent).toContain('Update failed');
  });

  it('can defer without installing', async () => {
    invoke.mockResolvedValueOnce('1.8.0');
    await act(() => vi.advanceTimersByTimeAsync(5000));
    act(() => node.querySelectorAll('button')[1].click());
    expect(node.textContent).toBe('');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('stays quiet offline', async () => {
    invoke.mockRejectedValueOnce(new Error('offline'));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(node.textContent).toBe('');
  });
});
