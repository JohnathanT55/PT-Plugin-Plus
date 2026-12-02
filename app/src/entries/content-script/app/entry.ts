import { mountApp } from "./init.ts";

(globalThis as Record<string, unknown>).__PTPP_MOUNT_CONTENT_APP__ = mountApp;
