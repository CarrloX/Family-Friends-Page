import { initializeApp, type FirebaseApp } from 'firebase/app';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, type Firestore } from 'firebase/firestore';
import {
  initializeAppCheck,
  ReCaptchaV3Provider,
  type AppCheck,
} from 'firebase/app-check';
import type { Auth, User, FirebaseAuthClient } from './firebaseAuthClient';

const AUTH_SESSION_HINT_KEY = 'family-friends-auth-session-v1';

type AuthSessionHint = 'pending' | 'authenticated' | 'no-session';

interface CachedAuthUserSnapshot {
  uid: string;
  email: string | null;
  isAnonymous: boolean;
}

type AuthStateListener = (user: User | null, isAdmin: boolean) => void;

/**
 * Configuración de Firebase Firestore y Auth.
 * Soporta variables con prefijo VITE_ o FIREBASE_.
 */
const firebaseConfig = {
  apiKey: (import.meta.env.VITE_FIREBASE_API_KEY || import.meta.env.FIREBASE_API_KEY || '') as string,
  authDomain: (import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || import.meta.env.FIREBASE_AUTH_DOMAIN || '') as string,
  projectId: (import.meta.env.VITE_FIREBASE_PROJECT_ID || import.meta.env.FIREBASE_PROJECT_ID || '') as string,
  storageBucket: (import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || import.meta.env.FIREBASE_STORAGE_BUCKET || '') as string,
  messagingSenderId: (import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || import.meta.env.FIREBASE_MESSAGING_SENDER_ID || '') as string,
  appId: (import.meta.env.VITE_FIREBASE_APP_ID || import.meta.env.FIREBASE_APP_ID || '') as string,
  measurementId: (import.meta.env.VITE_FIREBASE_MEASUREMENT_ID || import.meta.env.FIREBASE_MEASUREMENT_ID || '') as string,
};

let app: FirebaseApp | null = null;
let db: Firestore | null = null;
let auth: Auth | null = null;
let authClient: FirebaseAuthClient | null = null;
let authInitPromise: Promise<FirebaseAuthClient | null> | null = null;
let authStateUnsubscribe: (() => void) | null = null;
let hasReceivedInitialAuthState = false;
let isGlobalAuthListenersAttached = false;
const authStateListeners = new Set<AuthStateListener>();
let appCheck: AppCheck | null = null;
let isConfigured = false;

/**
 * Lee el marcador propio y versionado de la aplicación.
 * - Retorna `'authenticated' | 'pending' | 'no-session'` si el almacenamiento está disponible.
 * - Si no existe o contiene un valor inválido, retorna `'pending'` para ejecutar la comprobación de migración.
 * - Si el almacenamiento no está disponible (error/bloqueo), retorna `null` (fail-closed: solo carga bajo demanda).
 *
 * IMPORTANTE: Este marcador es exclusivamente una señal de carga; NUNCA concede permisos.
 */
function readAuthSessionHint(): AuthSessionHint | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(AUTH_SESSION_HINT_KEY);
    if (raw === 'authenticated' || raw === 'no-session' || raw === 'pending') {
      return raw;
    }
    return 'pending';
  } catch {
    return null;
  }
}

/**
 * Escribe de forma segura el marcador propio de sesión en localStorage.
 */
function writeAuthSessionHint(hint: AuthSessionHint): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(AUTH_SESSION_HINT_KEY, hint);
  } catch {
    // Almacenamiento no disponible o cuota agotada: mantener comportamiento fail-closed sin romper la app.
  }
}

/**
 * Determina si se debe precargar automáticamente Firebase Auth al montar el dashboard.
 * Solo decide si iniciar la carga del módulo; NUNCA concede permisos.
 */
export function shouldAutoLoadAuth(): boolean {
  const hint = readAuthSessionHint();
  return hint === 'authenticated' || hint === 'pending';
}

function handleCrossTabStorageEvent(event: StorageEvent): void {
  if (event.key !== AUTH_SESSION_HINT_KEY) {
    return;
  }
  if (typeof window !== 'undefined' && event.storageArea && event.storageArea !== window.localStorage) {
    return;
  }

  if (event.newValue === 'authenticated' || event.newValue === 'pending') {
    // Nunca otorga permisos por sí mismo: solo dispara la carga real de Firebase Auth
    // para que onAuthStateChanged + Custom Claims validen la sesión.
    if (!authClient && !authInitPromise && app && isConfigured) {
      void ensureAuthInitialized().catch(() => {
        notifyAuthStateListeners(null, false);
      });
    }
    return;
  }

  if (event.newValue === 'no-session') {
    // Invalidación fail-closed inmediata si otra pestaña cerró sesión.
    latestAuthOperationId++;
    clearCachedAuthorization();
    notifyAuthStateListeners(null, false);
  }
}

function handleOnlineRetryEvent(): void {
  if (authStateListeners.size === 0 || authClient || authInitPromise) {
    return;
  }
  if (!app || !isConfigured) {
    return;
  }
  if (shouldAutoLoadAuth()) {
    void ensureAuthInitialized().catch(() => {
      notifyAuthStateListeners(null, false);
    });
  }
}

function attachGlobalAuthListeners(): void {
  if (typeof window === 'undefined' || isGlobalAuthListenersAttached || authStateListeners.size === 0) {
    return;
  }
  window.addEventListener('storage', handleCrossTabStorageEvent);
  window.addEventListener('online', handleOnlineRetryEvent);
  isGlobalAuthListenersAttached = true;
}

function detachGlobalAuthListeners(): void {
  if (typeof window === 'undefined' || !isGlobalAuthListenersAttached || authStateListeners.size > 0) {
    return;
  }
  window.removeEventListener('storage', handleCrossTabStorageEvent);
  window.removeEventListener('online', handleOnlineRetryEvent);
  isGlobalAuthListenersAttached = false;
}

/**
 * Comprueba si las credenciales de Firebase configuradas son válidas (no de ejemplo ni vacías).
 */
function hasValidFirebaseConfig(): boolean {
  return (
    Boolean(firebaseConfig.apiKey) &&
    !firebaseConfig.apiKey.includes('XXXXXXXX') &&
    Boolean(firebaseConfig.projectId) &&
    !firebaseConfig.projectId.includes('tu-proyecto')
  );
}

/**
 * Inicializa Firebase App Check si se encuentra en entorno de navegador.
 */
function setupAppCheck(firebaseApp: FirebaseApp): AppCheck | null {
  if (typeof window === 'undefined') return null;

  const recaptchaSiteKey = (
    import.meta.env.VITE_RECAPTCHA_SITE_KEY ||
    import.meta.env.VITE_FIREBASE_APPCHECK_KEY ||
    ''
  ) as string;

  try {
    if (import.meta.env.DEV && !recaptchaSiteKey) {
      // Permite token de depuración para desarrollo local
      // @ts-expect-error - Flag global de depuración para App Check en desarrollo
      self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    }

    if (recaptchaSiteKey) {
      const instance = initializeAppCheck(firebaseApp, {
        provider: new ReCaptchaV3Provider(recaptchaSiteKey),
        isTokenAutoRefreshEnabled: true,
      });
      if (import.meta.env.DEV) {
        console.log('[System] Verificación de integridad inicializada.');
      }
      return instance;
    }
  } catch (appCheckErr) {
    if (import.meta.env.DEV) {
      console.warn('[System] No se pudo inicializar la verificación de integridad:', appCheckErr);
    }
  }

  return null;
}

/**
 * Inicializa Firebase si las credenciales han sido configuradas.
 * Detecta automáticamente si las llaves siguen siendo las de ejemplo.
 */
export function initFirebase(): { db: Firestore | null; isConfigured: boolean } {
  if (app) return { db, isConfigured };

  if (!hasValidFirebaseConfig()) {
    if (import.meta.env.DEV) {
      console.warn(
        '[System] Servicios remotos no configurados. Operando en modo local.'
      );
    }
    return { db: null, isConfigured: false };
  }

  try {
    app = initializeApp(firebaseConfig);
    db = initializeFirestore(app, {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    });
    isConfigured = true;
    appCheck = setupAppCheck(app);

    if (import.meta.env.DEV) {
      console.log('[System] Servicios remotos listos.');
    }
  } catch (err) {
    if (import.meta.env.DEV) {
      console.error('[System] Error al conectar los servicios:', err);
    }
    app = null;
    db = null;
    auth = null;
    authClient = null;
    authInitPromise = null;
    if (authStateUnsubscribe) {
      authStateUnsubscribe();
      authStateUnsubscribe = null;
    }
    hasReceivedInitialAuthState = false;
    appCheck = null;
    isConfigured = false;
  }

  return { db, isConfigured };
}

/**
 * Retorna la instancia actual de App Check, o null si no está configurada.
 */
export function getAppCheckInstance(): AppCheck | null {
  if (!app) {
    initFirebase();
  }
  return appCheck;
}

/**
 * Retorna la instancia actual de Firestore, o null si no está configurada.
 */
export function getFirestoreInstance(): Firestore | null {
  if (!app) {
    const result = initFirebase();
    return result.db;
  }
  return db;
}

/**
 * Retorna la instancia actual de Auth si ya fue cargada de forma diferida, o null si aún no se inicializó.
 */
export function getAuthInstance(): Auth | null {
  return auth;
}

/**
 * Inicializador asíncrono singleton de Firebase Auth.
 * Garantiza una única descarga e inicialización simultánea del módulo.
 * Si falla la importación dinámica o la inicialización, limpia `authInitPromise` para permitir reintentos
 * y conserva el marcador `'pending'` / `'authenticated'` cuando corresponde.
 */
export function ensureAuthInitialized(): Promise<FirebaseAuthClient | null> {
  if (!app) {
    initFirebase();
  }
  if (!app || !isConfigured) {
    return Promise.resolve(null);
  }
  if (authClient) {
    return Promise.resolve(authClient);
  }
  if (authInitPromise) {
    return authInitPromise;
  }

  const currentApp = app;
  authInitPromise = import('./firebaseAuthClient')
    .then((mod) => {
      const client = mod.createFirebaseAuthClient(currentApp);
      authClient = client;
      auth = client.auth;
      attachAuthStateListener(client);
      return client;
    })
    .catch((err) => {
      authInitPromise = null;
      authClient = null;
      auth = null;
      if (readAuthSessionHint() === 'pending') {
        writeAuthSessionHint('pending');
      }
      if (import.meta.env.DEV) {
        console.warn('[System] No fue posible inicializar el módulo de autenticación:', err);
      }
      throw err;
    });

  return authInitPromise;
}

/**
 * Verifica si Firebase está configurado y listo para usar Firestore.
 * Auth se carga bajo demanda y no bloquea la disponibilidad de Firestore.
 */
export function isFirebaseReady(): boolean {
  if (!app) {
    initFirebase();
  }
  return isConfigured && db !== null;
}

/**
 * Retorna el usuario actual de Firebase si Auth ya fue inicializado, o null en caso contrario.
 */
export function getCurrentUser(): User | null {
  return auth?.currentUser ?? null;
}

/**
 * Verifica si el usuario actual está genuinamente autenticado (no anónimo)
 * usando únicamente el estado validado en memoria por Firebase Auth.
 */
export function isUserAuthenticated(): boolean {
  return Boolean(cachedAuthUserSnapshot && !cachedAuthUserSnapshot.isAnonymous);
}

/**
 * Obtiene el email configurado para el administrador en las variables de entorno.
 * Falla explícitamente si `VITE_ADMIN_EMAIL` no ha sido definido para prevenir configuraciones ocultas.
 */
export function getConfiguredAdminEmail(): string {
  const envEmail = (
    import.meta.env.VITE_ADMIN_EMAIL ||
    import.meta.env.ADMIN_EMAIL ||
    ''
  ) as string;

  const email = envEmail.trim();
  if (!email) {
    throw new Error('VITE_ADMIN_EMAIL no está configurado en las variables de entorno.');
  }

  return email;
}

/**
 * Obtiene el email del usuario autenticado actualmente en Firebase Auth.
 */
export function getCurrentUserEmail(): string | null {
  return cachedAuthUserSnapshot ? cachedAuthUserSnapshot.email : null;
}

/**
 * @deprecated Utiliza `getCurrentUserEmail()` para reflejar con precisión que se trata del email del usuario autenticado actualmente.
 */
export const getCurrentAdminEmail = getCurrentUserEmail;

// ─── Estado en memoria de autorización (Custom Claims) ───────────────
let cachedAuthUserSnapshot: CachedAuthUserSnapshot | null = null;
let cachedUserUid: string | null = null;
let cachedIsAdmin = false;
let cachedClaims: Record<string, unknown> = {};

function clearCachedAuthorization(): void {
  cachedAuthUserSnapshot = null;
  cachedUserUid = null;
  cachedIsAdmin = false;
  cachedClaims = {};
}

function setCachedAuthUserSnapshot(user: User | null): void {
  if (user && !user.isAnonymous) {
    cachedAuthUserSnapshot = {
      uid: user.uid,
      email: user.email,
      isAnonymous: user.isAnonymous,
    };
  } else {
    cachedAuthUserSnapshot = null;
  }
}

/**
 * Evalúa si un usuario posee privilegios de administrador basándose en:
 * 1. Autoridad real: Custom Claim `request.auth.token.admin == true` (exigido estrictamente en firestore.rules).
 * 2. Criterio de transición exclusivo en UI: Correo de administrador configurado (permite compatibilidad transitoria
 *    en interfaz, pero cualquier mutación en base de datos será rechazada por el servidor si el token carece del claim).
 */
export function evaluateUserIsAdmin(user: User | null, claims?: Record<string, unknown>): boolean {
  if (!user || user.isAnonymous) return false;

  const currentClaims = claims ?? (cachedUserUid === user.uid ? cachedClaims : {});
  if (currentClaims.admin === true) {
    return true;
  }

  try {
    const configuredEmail = getConfiguredAdminEmail();
    if (user.email?.toLowerCase() === configuredEmail.toLowerCase()) {
      return true;
    }
  } catch {
    // Si VITE_ADMIN_EMAIL no está configurado, la autorización depende exclusivamente del Custom Claim
  }

  return false;
}

/**
 * Verifica de forma síncrona si el usuario actual posee autorización de administrador
 * según los claims validados en memoria por Firebase Auth.
 */
export function isCurrentUserAdmin(): boolean {
  if (!cachedAuthUserSnapshot || cachedAuthUserSnapshot.isAnonymous || cachedAuthUserSnapshot.uid !== cachedUserUid) {
    return false;
  }
  return cachedIsAdmin;
}

/**
 * Retorna los claims actuales del usuario autenticado almacenados en memoria.
 */
export function getCurrentUserClaims(): Record<string, unknown> {
  if (!cachedAuthUserSnapshot || cachedAuthUserSnapshot.isAnonymous || cachedAuthUserSnapshot.uid !== cachedUserUid) {
    return {};
  }
  return { ...cachedClaims };
}

let latestAuthOperationId = 0;

/**
 * Refresca de forma asíncrona los claims del token mediante Firebase Auth.
 * Permite recibir explícitamente el `targetUser` a evaluar (o resuelve `client.auth.currentUser` por defecto).
 * Protege contra condiciones de carrera descartando el resultado si el usuario activo cambió
 * mientras se esperaba la respuesta de red.
 */
export async function refreshCurrentUserClaims(
  forceRefresh = false,
  targetUser?: User | null
): Promise<boolean> {
  const client =
    authClient ??
    (shouldAutoLoadAuth() || targetUser ? await ensureAuthInitialized().catch(() => null) : null);
  if (!client) {
    clearCachedAuthorization();
    return false;
  }

  const user = targetUser !== undefined ? targetUser : client.auth.currentUser;
  if (!user || user.isAnonymous) {
    clearCachedAuthorization();
    return false;
  }

  setCachedAuthUserSnapshot(user);

  // Si el usuario autenticado cambió respecto a la caché, invalidar inmediatamente
  if (cachedUserUid !== user.uid) {
    cachedUserUid = user.uid;
    cachedIsAdmin = false;
    cachedClaims = {};
  }

  try {
    const tokenResult = await client.getIdTokenResult(user, forceRefresh);

    // Verificación post-red: comprobar que el usuario autenticado en la sesión sigue siendo
    // el mismo tras la resolución asíncrona (previene contaminación por respuestas desordenadas).
    const activeUser = client.auth.currentUser;
    if (activeUser?.uid !== user.uid) {
      return false;
    }

    setCachedAuthUserSnapshot(activeUser);
    cachedClaims = (tokenResult.claims ?? {}) as Record<string, unknown>;
    cachedIsAdmin = evaluateUserIsAdmin(activeUser, cachedClaims);
  } catch (err) {
    if (import.meta.env.DEV) {
      console.warn('[System] No fue posible verificar la sesión:', err);
    }
    // Solo limpiar privilegios si el usuario actual sigue siendo el que falló
    if (client.auth.currentUser?.uid === user.uid) {
      cachedIsAdmin = false;
      cachedClaims = {};
    }
    return false;
  }

  return cachedIsAdmin;
}

function notifyAuthStateListeners(user: User | null, isAdmin: boolean): void {
  for (const listener of authStateListeners) {
    listener(user, isAdmin);
  }
}

function attachAuthStateListener(client: FirebaseAuthClient): void {
  if (authStateUnsubscribe) {
    return;
  }

  authStateUnsubscribe = client.onAuthStateChanged(
    client.auth,
    async (user) => {
      const operationId = ++latestAuthOperationId;

      // Invalidación inmediata en memoria antes de resolver claims:
      // Evita cualquier ventana de tiempo donde privilegios del usuario anterior queden expuestos
      clearCachedAuthorization();

      if (user && !user.isAnonymous) {
        setCachedAuthUserSnapshot(user);
        // Confirmación real de Firebase Auth: existe usuario persistido.
        // Es únicamente una señal para cargar Auth en futuras visitas; NO otorga privilegios.
        writeAuthSessionHint('authenticated');

        // false: reutiliza el token válido existente sin forzar petición de red redundante,
        // permitiendo además resolución fluida en escenarios offline.
        const isAdmin = await refreshCurrentUserClaims(false, user);

        // Descartar si ocurrió otro cambio de estado de autenticación mientras se esperaba la red
        if (operationId !== latestAuthOperationId) {
          return;
        }

        hasReceivedInitialAuthState = true;
        notifyAuthStateListeners(user, isAdmin);
      } else {
        writeAuthSessionHint('no-session');

        if (operationId !== latestAuthOperationId) {
          return;
        }

        hasReceivedInitialAuthState = true;
        notifyAuthStateListeners(null, false);
      }
    },
    (error) => {
      if (import.meta.env.DEV) {
        console.warn('[System] Error en el observador de autenticación:', error);
      }
      // Error de inicialización/conexión: mantener comportamiento fail-closed sin marcar 'no-session'.
      clearCachedAuthorization();
      if (readAuthSessionHint() === 'pending') {
        writeAuthSessionHint('pending');
      }
      notifyAuthStateListeners(null, false);
    }
  );
}

/**
 * Permite suscribirse a cambios de estado de autenticación y autorización de Firebase.
 * Mantiene una única suscripción subyacente a `onAuthStateChanged` y carga Auth automáticamente
 * solo cuando el marcador propio es `'authenticated'` o `'pending'`.
 * Retorna una función para cancelar la suscripción del listener.
 */
export function subscribeToAuthState(
  callback: AuthStateListener
): () => void {
  if (!app) {
    initFirebase();
  }
  if (!app || !isConfigured) {
    callback(null, false);
    return () => {};
  }

  authStateListeners.add(callback);
  attachGlobalAuthListeners();

  if (authClient) {
    if (hasReceivedInitialAuthState) {
      const current = authClient.auth.currentUser;
      const admin = isCurrentUserAdmin();
      queueMicrotask(() => {
        if (authStateListeners.has(callback)) {
          callback(current && !current.isAnonymous ? current : null, admin);
        }
      });
    }
  } else if (!authInitPromise && shouldAutoLoadAuth()) {
    void ensureAuthInitialized().catch(() => {
      // Mantiene el marcador ('pending' o 'authenticated') para permitir reintentos.
      if (authStateListeners.has(callback)) {
        callback(null, false);
      }
    });
  }

  return () => {
    authStateListeners.delete(callback);
    detachGlobalAuthListeners();
  };
}

/**
 * Inicia sesión de administrador mediante el SDK cliente de Firebase Auth de forma atómica.
 * La autenticación se resuelve directamente contra la API de Google Identity Toolkit (BaaS).
 * Tras autenticar, fuerza la lectura inmediata de los Custom Claims emitidos en el token y valida
 * la autorización (admin === true). Si la cuenta carece de privilegios, revoca inmediatamente la
 * sesión para garantizar atomicidad (autenticación + autorización = sesión administrativa).
 */
export async function signInAdmin(email: string, password: string): Promise<User> {
  const client = await ensureAuthInitialized();
  if (!client) {
    throw new Error('Firebase Auth no está disponible o no se ha configurado.');
  }

  const credential = await client.signInWithEmailAndPassword(client.auth, email.trim(), password);
  // Refrescar claims inmediatamente tras iniciar sesión pasando explícitamente el usuario autenticado
  const isAdmin = await refreshCurrentUserClaims(true, credential.user);

  if (!isAdmin) {
    await signOutAdmin();
    throw new Error('AUTHORIZATION_FAILED');
  }

  writeAuthSessionHint('authenticated');
  return credential.user;
}

/**
 * Cierra la sesión activa de Firebase Auth y limpia la caché de autorización en memoria.
 * Solo actualiza el marcador a `'no-session'` tras completar el cierre correctamente.
 */
export async function signOutAdmin(): Promise<void> {
  latestAuthOperationId++;
  clearCachedAuthorization();
  const hint = readAuthSessionHint();

  if (authClient || hint === 'authenticated' || hint === 'pending') {
    try {
      const client = await ensureAuthInitialized();
      if (client) {
        await client.signOut(client.auth);
      }
    } catch (err) {
      // Mantiene el estado en memoria fail-closed sincronizado con la UI y conserva el marcador previo.
      notifyAuthStateListeners(null, false);
      throw err;
    }
  }

  writeAuthSessionHint('no-session');
}
