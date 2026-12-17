import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
// Self-hosted fonts (Space Grotesk for UI, JetBrains Mono for data) + Font Awesome 6 icons — same stack as the Stitch design
import '@fontsource/space-grotesk/400.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/600.css';
import '@fontsource/space-grotesk/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/600.css';
import '@fontsource/jetbrains-mono/700.css';
import '@fortawesome/fontawesome-free/css/all.min.css';
import App from './App.tsx';
import './index.css';
import { isDynamicImportError, triggerSafeChunkReload } from './utils/lazyRetry';

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, errorMessage: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'An unexpected application error occurred.',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    if (isDynamicImportError(error) && triggerSafeChunkReload()) {
      return;
    }
    console.error('[AppErrorBoundary] Uncaught UI error:', error, info?.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex h-screen items-center justify-center bg-[#050608] text-slate-100 p-4">
          <div className="w-full max-w-md bg-[#0d0f17] border border-white/10 border-t-2 border-t-rose-500 p-8 text-center space-y-5 shadow-2xl">
            <div className="mx-auto w-12 h-12 border border-rose-500/40 flex items-center justify-center font-mono font-bold text-rose-400 bg-rose-500/10">
              !
            </div>
            <div className="space-y-2">
              <h1 className="text-xl font-bold tracking-tight text-white">Application Render Error</h1>
              <p className="font-mono text-xs text-slate-300 leading-relaxed break-words">
                {this.state.errorMessage}
              </p>
            </div>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="w-full px-6 py-3 bg-emerald-400 text-slate-950 font-mono text-xs font-bold uppercase tracking-[0.08em] hover:shadow-[0_0_14px_rgba(0,255,157,0.55)] transition-shadow cursor-pointer"
            >
              Reload Application
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>,
);
