import { defineConfig } from "vitest/config";

export default defineConfig({
    define: {
        __BACKEND_URL__: JSON.stringify("http://localhost:8000"),
        __APP_VERSION__: JSON.stringify("test")
    },
    test: {
        include: ["tests/**/*.test.ts"],
        environment: "node"
    }
});
