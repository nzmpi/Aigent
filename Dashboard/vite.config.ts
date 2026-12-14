import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";

export default defineConfig(({ mode }) => ({
    plugins: [react(), tailwind()],
    // `vite preview` takes host, cors and proxy from here too.
    server: {
        host: "127.0.0.1",
        port: 5173,
        cors: false,
        // No other page may frame this one and steer clicks on Approve or Reject.
        headers: { "Content-Security-Policy": "frame-ancestors 'none'" },
        proxy: {
            "/api":
                loadEnv(mode, ".", "API_").API_URL || "http://127.0.0.1:3000",
        },
    },
}));
