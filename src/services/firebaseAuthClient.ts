import type { FirebaseApp } from 'firebase/app';
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  getIdTokenResult,
  type Auth,
} from 'firebase/auth';

export interface FirebaseAuthClient {
  auth: Auth;
  signInWithEmailAndPassword: typeof signInWithEmailAndPassword;
  signOut: typeof signOut;
  onAuthStateChanged: typeof onAuthStateChanged;
  getIdTokenResult: typeof getIdTokenResult;
}

export type { Auth, User } from 'firebase/auth';

/**
 * Inicializa Firebase Authentication sobre la instancia existente de FirebaseApp.
 * Concentra el único import estático de `firebase/auth` para aislarlo en un chunk diferido.
 */
export function createFirebaseAuthClient(firebaseApp: FirebaseApp): FirebaseAuthClient {
  return {
    auth: getAuth(firebaseApp),
    signInWithEmailAndPassword,
    signOut,
    onAuthStateChanged,
    getIdTokenResult,
  };
}
