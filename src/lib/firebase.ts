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

const hasFirebaseConfig = Boolean(firebaseConfig.apiKey && firebaseConfig.projectId);

let firebaseApp = null;
let firebaseAuth: Auth | null = null;
let firebaseGoogleProvider: GoogleAuthProvider | null = null;
let firebaseInitErrorMsg: string | null = null;

if (typeof window !== 'undefined' || hasFirebaseConfig) {
  if (!firebaseConfig.apiKey) {
    firebaseInitErrorMsg = 'Missing Firebase client configuration (VITE_FIREBASE_API_KEY).';
  } else {
    try {
      firebaseApp = initializeApp(firebaseConfig);
      firebaseAuth = getAuth(firebaseApp);
      firebaseGoogleProvider = new GoogleAuthProvider();
    } catch (err: any) {
      firebaseInitErrorMsg = err?.message || 'Failed to initialize Firebase Authentication.';
      console.error('[Firebase Init Error]:', err);
    }
  }
}

export const firebaseInitError = firebaseInitErrorMsg;
export const auth: Auth = firebaseAuth as Auth;
export const googleAuthProvider: GoogleAuthProvider = firebaseGoogleProvider as GoogleAuthProvider;
