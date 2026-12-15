import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import "./index.css";

const qc = new QueryClient({
    defaultOptions: {
        // "always": the backend is on this machine, so it answers without internet too.
        queries: { retry: 1, retryDelay: 500, networkMode: "always" },
    },
});

ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
        <QueryClientProvider client={qc}>
            <App />
        </QueryClientProvider>
    </React.StrictMode>,
);
