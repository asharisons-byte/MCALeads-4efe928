import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, type Auth } from 'firebase/auth';

const env: Record<string, string | undefined> =
  typeof import.meta !== 'undefined' && (import.meta as any).env
    ? (import.meta as any).env
    : {};

const firebaseConfig = {
  apiKey: env.VITE_FIREBASE_API_KEY,
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: env.VITE_FIREBASE_APP_ID,
};

const canInitialize = typeof window !== 'undefined' || Boolean(firebaseConfig.apiKey);

const app = canInitialize ? initializeApp(firebaseConfig) : null;
export const auth: Auth = (app ? getAuth(app) : null) as Auth;
export const googleAuthProvider: GoogleAuthProvider = (app
  ? new GoogleAuthProvider()
  : null) as GoogleAuthProvider;
