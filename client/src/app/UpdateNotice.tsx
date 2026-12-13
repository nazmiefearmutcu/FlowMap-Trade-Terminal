import { useEffect, useState } from 'react';
import { useT } from '../i18n/useT';

export function UpdateNotice(): JSX.Element | null {
  const t = useT();
  const [version, setVersion] = useState<string | null>(null);
  const [phase, setPhase] = useState<'ready' | 'busy' | 'error'>('ready');

  useEffect(() => {
    const bridge = window.__TAURI_INTERNALS__;
    if (!bridge?.invoke) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void bridge.invoke?.('check_update').then((v) => {
        if (active && typeof v === 'string' && v) setVersion(v);
      }).catch(() => { /* Offline launches stay quiet. */ });
    }, 5000);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, []);

  if (!version) return null;
  const install = async (): Promise<void> => {
    const bridge = window.__TAURI_INTERNALS__;
    if (!bridge?.invoke || phase !== 'ready') return;
    setPhase('busy');
    try {
      await bridge.invoke('install_update', { version });
    } catch {
      setPhase('error');
    }
  };
  return (
    <div className="app-notice" role="status">
      {phase === 'ready' && (
        <>
          <span>{t('update.ready', { version })}</span>
          <button type="button" onClick={() => void install()}>{t('update.install')}</button>
        </>
      )}
      {phase === 'busy' && <span>{t('update.busy')}</span>}
      {phase === 'error' && <span>{t('update.error')}</span>}
      {phase !== 'busy' && (
        <button type="button" onClick={() => setVersion(null)}>{t('update.later')}</button>
      )}
    </div>
  );
}
