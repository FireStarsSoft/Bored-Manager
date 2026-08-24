/// <reference types="vite/client" />

declare const __APP_VERSION__: string

// A plain .css side-effect import resolves to a real file, so TypeScript 6 looks
// for declarations for it and vite/client's `declare module '*.css'` never gets a
// say (TS2882). Vite is what actually loads this stylesheet; TS only needs to be
// told the specifier is a module.
declare module 'react-grid-layout/css/styles.css'
