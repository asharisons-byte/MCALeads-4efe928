import React, { useState, useEffect } from 'react';
import {
  ShieldCheck,
  Mail,
  ArrowRight,
  Lock,
  CheckCircle,
  AlertCircle,
} from 'lucide-react';
import { ClientPortalUser } from '../../types/clientPortal';
import {
  loginClientPortal,
  consumeInviteTokenLogin,
} from '../../services/clientPortalService';

interface ClientLoginViewProps {
  onLoginSuccess: (user: ClientPortalUser) => void;
  onExitToAgencySuite: () => void;
}

export const ClientLoginView: React.FC<ClientLoginViewProps> = ({
  onLoginSuccess,
  onExitToAgencySuite,
}) => {
  const [email, setEmail] = useState('');
  const [pin, setPin] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [tokenStatus, setTokenStatus] = useState<string | null>(null);

  // Check URL params for ?token= on mount and auto-authenticate matching invite record
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const inviteToken = params.get('token');
    if (!inviteToken) return;

    setIsLoading(true);
    setTokenStatus('Verifying your secure invitation link...');
    setErrorMessage(null);

    const result = consumeInviteTokenLogin(inviteToken);
    // Clean token query param from URL without reloading
    try {
      const cleanUrl = `${window.location.pathname}${window.location.hash || ''}`;
      window.history.replaceState({}, document.title, cleanUrl);
    } catch {
      // Ignore history errors in restricted frames
    }

    if (result.success && result.user) {
      onLoginSuccess(result.user);
    } else {
      setTokenStatus(null);
      setErrorMessage(
        result.error ||
          'This invite link is invalid or expired. Contact Marketing Charm Agency for a new link.'
      );
      setIsLoading(false);
    }
  }, [onLoginSuccess]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedEmail = email.trim().toLowerCase();
    if (!trimmedEmail) {
      setErrorMessage('Please enter your authorized email address.');
      return;
    }

    setIsLoading(true);
    setErrorMessage(null);

    const result = loginClientPortal(trimmedEmail, pin);
    if (result.success && result.session) {
      onLoginSuccess(result.session.user);
    } else {
      setErrorMessage(
        result.error ||
          "Your account isn't set up yet. Contact Marketing Charm Agency to request access."
      );
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 flex flex-col justify-between p-4 sm:p-8 font-sans text-slate-100 selection:bg-indigo-500 selection:text-white">
      {/* Top Header */}
      <header className="w-full max-w-5xl mx-auto flex items-center justify-between py-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-indigo-500 via-indigo-600 to-purple-600 flex items-center justify-center text-white font-extrabold shadow-lg shadow-indigo-500/20">
            MCA
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-white tracking-wide">
                Marketing Charm Agency
              </span>
              <span className="text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
                Client Portal
              </span>
            </div>
            <p className="text-[11px] text-slate-400">Your Digital Growth Command Center</p>
          </div>
        </div>

        <button
          onClick={onExitToAgencySuite}
          className="text-xs text-slate-400 hover:text-white flex items-center gap-1.5 transition-colors"
        >
          <span>Return to Internal Agency Suite</span>
          <ArrowRight className="w-3.5 h-3.5" />
        </button>
      </header>

      {/* Main Login Card */}
      <main className="w-full max-w-md mx-auto my-8">
        <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-8 shadow-2xl backdrop-blur-md space-y-6">
          <div className="text-center space-y-2">
            <div className="w-12 h-12 rounded-2xl bg-indigo-500/10 text-indigo-400 border border-indigo-500/20 mx-auto flex items-center justify-center">
              <ShieldCheck className="w-6 h-6" />
            </div>
            <h2 className="text-xl font-bold text-white">Client Portal Sign-In</h2>
            <p className="text-xs text-slate-400 max-w-xs mx-auto">
              Enter your authorized work email to access campaign reports, deliverables, approvals, and agency messaging.
            </p>
          </div>

          {tokenStatus && (
            <div className="p-3 bg-indigo-950/50 border border-indigo-700/60 rounded-xl text-indigo-200 text-xs flex items-center gap-2">
              <CheckCircle className="w-4 h-4 text-indigo-400 shrink-0" />
              <span>{tokenStatus}</span>
            </div>
          )}

          {errorMessage && (
            <div className="p-3.5 bg-rose-950/40 border border-rose-800/80 rounded-xl text-rose-200 text-xs flex items-start gap-2.5 leading-relaxed">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{errorMessage}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                Authorized Client Email
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@yourcompany.com"
                  className="w-full pl-10 pr-4 py-2.5 bg-slate-800/80 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                Access PIN / Password <span className="text-slate-500 font-normal">(if set for your account)</span>
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="password"
                  value={pin}
                  onChange={(e) => setPin(e.target.value)}
                  placeholder="Optional unless PIN is enabled"
                  className="w-full pl-10 pr-4 py-2.5 bg-slate-800/80 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={isLoading || !email.trim()}
              className="w-full py-3 rounded-xl bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-700 hover:to-purple-700 disabled:opacity-50 text-white text-xs font-bold shadow-lg shadow-indigo-600/20 transition-all flex items-center justify-center gap-2"
            >
              {isLoading ? (
                <span>Authenticating Secure Session...</span>
              ) : (
                <>
                  <span>Request Access</span>
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>
          </form>

          {/* Privacy & Zero Leakage Guarantee Notice */}
          <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800 text-[11px] text-slate-400 space-y-1">
            <div className="flex items-center gap-1.5 font-bold text-slate-300">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
              <span>Strict Data Isolation Standard</span>
            </div>
            <p className="leading-relaxed">
              Client organization boundaries are enforced with cryptographic isolation. Clients can only access approved deliverables, published monthly reports, and direct communication channels.
            </p>
          </div>
        </div>
      </main>

      {/* Footer */}
      <footer className="w-full max-w-5xl mx-auto text-center py-4 text-[11px] text-slate-500">
        Marketing Charm Agency Client Experience Platform
      </footer>
    </div>
  );
};
