import { defineConfig } from 'vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import { VitePWA } from 'vite-plugin-pwa'

const steamProxyConfig = {
  '/api/steam-store': {
    target: 'https://store.steampowered.com',
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/api\/steam-store/, ''),
  },
  '/api/steam-web': {
    target: 'https://api.steampowered.com',
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/api\/steam-web/, ''),
  },
  '/api/steam-community': {
    target: 'https://steamcommunity.com',
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/api\/steam-community/, ''),
  },
};

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    babel({ presets: [reactCompilerPreset()] }),
    VitePWA({
      registerType: 'prompt',
      includeAssets: ['favicon.svg', 'icons.svg', 'icons/icon.png'],
      manifest: {
        name: 'Steam Family - Votación de Juegos',
        short_name: 'Steam Votes',
        description: 'Sistema de votación de juegos y gestión de Aura para el grupo de Steam Family.',
        theme_color: '#1b2838',
        background_color: '#0b0e14',
        display: 'standalone',
        orientation: 'any',
        icons: [
          {
            src: '/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{html,js,css,ico,png,svg,woff2}'],
        globIgnores: [
          '**/GameSearchEditor-*.js',
          '**/FinishVotingModal-*.js',
          '**/AdminPinModal-*.js',
          '**/firebaseAuthClient-*.js',
        ],
        cleanupOutdatedCaches: true,
        runtimeCaching: [
          {
            urlPattern: /\/assets\/(?:GameSearchEditor|FinishVotingModal|AdminPinModal|firebaseAuthClient)-[^/]+\.js$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'admin-lazy-chunks',
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 30 * 24 * 60 * 60, // 30 días
              },
              cacheableResponse: {
                statuses: [200],
              },
            },
          },
          {
            urlPattern: /\.(?:woff2?|ttf|otf|eot)$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'app-fonts-cache',
              expiration: {
                maxEntries: 30,
                maxAgeSeconds: 365 * 24 * 60 * 60, // 1 año
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'google-fonts-stylesheets-cache',
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 365 * 24 * 60 * 60, // 1 año
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'google-fonts-webfonts-cache',
              expiration: {
                maxEntries: 30,
                maxAgeSeconds: 365 * 24 * 60 * 60, // 1 año
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /^https:\/\/(?:.*\.firebaseio\.com|firestore\.googleapis\.com|identitytoolkit\.googleapis\.com|securetoken\.googleapis\.com)\/.*/i,
            handler: 'NetworkOnly',
          },
          {
            urlPattern: /^https:\/\/(?:.*\.steamstatic\.com|images\.unsplash\.com)\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'steam-and-external-images-cache',
              expiration: {
                maxEntries: 50,
                maxAgeSeconds: 30 * 24 * 60 * 60, // 30 días
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /\/(?:favicon\.svg|icons\.svg|icons\/.*)$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'local-images-icons-cache',
              expiration: {
                maxEntries: 50,
                maxAgeSeconds: 30 * 24 * 60 * 60, // 30 días
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
        ],
        navigateFallback: undefined,
      },
    }),
  ],
  envPrefix: ['VITE_', 'FIREBASE_'],
  build: {
    chunkSizeWarningLimit: 1000,
  },
  server: {
    proxy: steamProxyConfig,
  },
  preview: {
    proxy: steamProxyConfig,
  },
})

