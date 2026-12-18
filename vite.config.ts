import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'path'

const root = resolve(__dirname)

export default defineConfig({
  plugins: [react()],
  root: resolve(root, 'src/renderer'),
  base: './',
  build: {
    outDir: resolve(root, 'out/renderer'),
    emptyOutDir: true
  },
  resolve: {
    alias: {
      '@': resolve(root, 'src/renderer')
    }
  },
  server: {
    port: 5173,
    host: true
  }
})
