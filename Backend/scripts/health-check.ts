import { buildApp } from "../src/app.js";

const app = buildApp();
const res = await app.inject({ method: "GET", url: "/health" });
if (res.statusCode !== 200 || res.json().ok !== true) {
    throw new Error("FAIL /health");
}
console.log("ok  /health");
await app.close();
