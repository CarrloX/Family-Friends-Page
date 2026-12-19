import { useState, useEffect, useCallback, useRef } from 'react';
import type React from 'react';
import {
  getAdminAccessState,
  loginAdminWithPassword,
  logoutAdmin,
  type AdminAccessState,
  type AuthResult,
} from '../services/accessControl';
import {
  subscribeToAuthState,
  ensureAuthInitialized,
  shouldAutoLoadAuth,
} from '../services/firebaseConfig';
import { useAdminShortcut } from './useAdminShortcut';

const ADMIN_QUERY_AUTH_TIMEOUT_MS = 3000;

export interface UseAdminAuthOptions {
  isImportingRef: React.RefObject<boolean>;
  setIsEditMode: React.Dispatch<React.SetStateAction<boolean>>;
  onAdminReset?: () => void;
}

export interface UseAdminAuthReturn {
  adminAccess: AdminAccessState;
  canManageContent: boolean;
  showPinModal: boolean;
  requestAdminUnlockViaModal: (forceOpen?: boolean) => Promise<boolean>;
  handlePinSubmit: (password: string) => Promise<AuthResult>;
  handleLogoutAdmin: () => Promise<void>;
  handlePinCancel: () => void;
}

export function useAdminAuth({
  isImportingRef,
  setIsEditMode,
  onAdminReset,
}: UseAdminAuthOptions): UseAdminAuthReturn {
  const [adminAccess, setAdminAccess] = useState(() => getAdminAccessState());
  const canManageContent = adminAccess.canManageContent;
  const [showPinModal, setShowPinModal] = useState<boolean>(false);
  const [hasInitialAuthSettled, setHasInitialAuthSettled] = useState<boolean>(
    () => !shouldAutoLoadAuth()
  );

  const pinModalResolveRef = useRef<((value: boolean) => void) | null>(null);
  const pendingUnlockPromiseRef = useRef<Promise<boolean> | null>(null);
  const hasHandledAdminQueryRef = useRef<boolean>(false);

  const resolvePendingPinModal = useCallback((value: boolean) => {
    const resolve = pinModalResolveRef.current;
    pinModalResolveRef.current = null;
    pendingUnlockPromiseRef.current = null;
    setShowPinModal(false);
    resolve?.(value);
  }, []);

  // Suscripción en tiempo real al estado de autenticación de Firebase
  useEffect(() => {
    const unsubscribe = subscribeToAuthState(() => {
      setAdminAccess(getAdminAccessState());
      setHasInitialAuthSettled(true);
    });
    return unsubscribe;
  }, []);

  // Evita bloquear indefinidamente ?admin=true si la carga o validación inicial de Auth queda colgada
  useEffect(() => {
    if (hasInitialAuthSettled) return;
    const timeoutId = window.setTimeout(() => {
      setHasInitialAuthSettled(true);
    }, ADMIN_QUERY_AUTH_TIMEOUT_MS);
    return () => window.clearTimeout(timeoutId);
  }, [hasInitialAuthSettled]);

  // La limpieza de una eventual Promise pendiente del modal PIN al desmontar
  useEffect(() => {
    return () => {
      const resolve = pinModalResolveRef.current;
      pinModalResolveRef.current = null;
      pendingUnlockPromiseRef.current = null;
      resolve?.(false);
    };
  }, []);

  // Si el modal PIN está abierto y se restaura una sesión administrativa válida, cerrarlo automáticamente
  useEffect(() => {
    if (!showPinModal || !adminAccess.isAdmin) {
      return;
    }
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        resolvePendingPinModal(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [showPinModal, adminAccess.isAdmin, resolvePendingPinModal]);

  // Si el usuario no tiene permisos de administración, reiniciar estados asociados
  useEffect(() => {
    if (!canManageContent) {
      void Promise.resolve().then(() => {
        setIsEditMode(false);
        onAdminReset?.();
      });
    }
  }, [canManageContent, setIsEditMode, onAdminReset]);

  // Desbloqueo de admin vía modal BottomSheet (reemplaza window.prompt)
  const requestAdminUnlockViaModal = useCallback((forceOpen = false): Promise<boolean> => {
    const state = getAdminAccessState();
    if (state.isAdmin && !forceOpen) {
      return Promise.resolve(true);
    }

    // Precarga el módulo de autenticación en paralelo mientras se abre el modal
    void ensureAuthInitialized().catch(() => {
      // El error se gestionará si el usuario intenta iniciar sesión
    });

    if (pendingUnlockPromiseRef.current !== null) {
      return pendingUnlockPromiseRef.current;
    }

    const unlockPromise = new Promise<boolean>((resolve) => {
      pinModalResolveRef.current = resolve;
      setShowPinModal(true);
    });

    pendingUnlockPromiseRef.current = unlockPromise;
    return unlockPromise;
  }, []);

  // Si la URL contiene ?admin=true y el usuario no tiene privilegios de admin,
  // esperar la primera resolución real de Auth (cuando existe marcador 'authenticated'/'pending')
  // antes de abrir el modal para evitar el parpadeo innecesario.
  useEffect(() => {
    if (!hasInitialAuthSettled || hasHandledAdminQueryRef.current) {
      return;
    }
    const state = getAdminAccessState();
    hasHandledAdminQueryRef.current = true;
    if (state.requestedAdmin && !state.isAdmin) {
      void requestAdminUnlockViaModal(true);
    }
  }, [hasInitialAuthSettled, requestAdminUnlockViaModal]);

  // Handler cuando el usuario envía la contraseña en el modal
  const handlePinSubmit = useCallback(
    async (password: string): Promise<AuthResult> => {
      const result = await loginAdminWithPassword(password);
      if (result.success) {
        setAdminAccess(getAdminAccessState());
        resolvePendingPinModal(true);
      }
      return result;
    },
    [resolvePendingPinModal]
  );

  const handleLogoutAdmin = useCallback(async () => {
    if (isImportingRef.current) return;
    await logoutAdmin();
    setAdminAccess(getAdminAccessState());
    setIsEditMode(false);
    onAdminReset?.();
  }, [isImportingRef, setIsEditMode, onAdminReset]);

  const handlePinCancel = useCallback(() => {
    resolvePendingPinModal(false);
  }, [resolvePendingPinModal]);

  // Atajo de teclado Shift + Alt + A (o Alt + Shift + A) para acceso de admin
  useAdminShortcut(requestAdminUnlockViaModal, setIsEditMode);

  return {
    adminAccess,
    canManageContent,
    showPinModal,
    requestAdminUnlockViaModal,
    handlePinSubmit,
    handleLogoutAdmin,
    handlePinCancel,
  };
}
