import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
    proxy: {
      '/api': {
        target: 'https://aurora-backend-uh5v.onrender.com',
        changeOrigin: true
      },
      '/socket': {
        target: 'wss://aurora-backend-uh5v.onrender.com',
        ws: true,
        configure: (proxy) => {
          proxy.on('error', () => {}) // suppress ECONNRESET noise when backend restarts
        }
      }
    }
  }
})
