import React, { Component, ErrorInfo, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { installTauriDesktopBridge } from './services/tauriDesktopBridge';
import App from './App';
import './index.css';

installTauriDesktopBridge();

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
  recoverCount: number;
}

export class AppErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  private autoRecoverTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      errorInfo: null,
      recoverCount: 0,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('[AppErrorBoundary] Перехвачен сбой рендеринга:', error, errorInfo);
    this.setState({ errorInfo });

    // Автоматическое мгновенное самовосстановление интерфейса (до 5 раз подряд без перезагрузки окна)
    if (this.state.recoverCount < 5) {
      if (this.autoRecoverTimer) clearTimeout(this.autoRecoverTimer);
      this.autoRecoverTimer = setTimeout(() => {
        this.setState(prev => ({
          hasError: false,
          error: null,
          errorInfo: null,
          recoverCount: prev.recoverCount + 1,
        }));
      }, 350);
    }
  }

  componentWillUnmount() {
    if (this.autoRecoverTimer) {
      clearTimeout(this.autoRecoverTimer);
    }
  }

  handleManualRecover = () => {
    this.setState({
      hasError: false,
      error: null,
      errorInfo: null,
      recoverCount: 0,
    });
  };

  handleFullReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen w-full bg-[#020617] text-slate-100 flex items-center justify-center p-6 select-none font-sans">
          <div className="max-w-lg w-full bg-slate-900/95 border border-amber-500/40 rounded-2xl p-6 shadow-2xl space-y-4">
            <div className="flex items-center space-x-3">
              <div className="w-10 h-10 rounded-xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center text-amber-400 font-bold text-lg">
                ⚡
              </div>
              <div>
                <h2 className="text-base font-bold text-white">
                  Автоматическое восстановление интерфейса...
                </h2>
                <p className="text-xs text-slate-400">
                  Сработала защита от сбоя отрисовки компонента (Попытка #{this.state.recoverCount + 1})
                </p>
              </div>
            </div>

            {this.state.error && (
              <div className="bg-black/60 border border-slate-800 rounded-xl p-3 text-[11px] font-mono text-rose-300 overflow-x-auto max-h-32">
                {this.state.error.message || String(this.state.error)}
              </div>
            )}

            <div className="flex items-center justify-end space-x-3 pt-2">
              <button
                type="button"
                onClick={this.handleManualRecover}
                className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-black font-bold text-xs cursor-pointer transition-all shadow-lg shadow-amber-500/20"
              >
                Восстановить мгновенно
              </button>
              <button
                type="button"
                onClick={this.handleFullReload}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold text-xs cursor-pointer transition-all"
              >
                Обновить окно
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>
);
