import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // Porta fixa do monitoring: a TV aponta para 10.82.5.143:5173, então o
    // frontend usa a 5173. strictPort evita que, se outra coisa ocupar a
    // porta, o Vite suba em outra sem aviso (a TV quebraria em silêncio).
    port: 5173,
    strictPort: true,
    proxy: {
      // Proxy explícito para IPv4: "localhost" pode resolver para ::1 e,
      // nesta máquina, outra API também escuta em ::1:3001 — o proxy
      // precisa ir sempre para a nossa API (127.0.0.1:3001).
      '/api': 'http://127.0.0.1:3001',
    },
  },
})
