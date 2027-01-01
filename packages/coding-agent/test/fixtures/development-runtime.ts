import { enableDevelopmentRuntime } from "../../src/config.ts";

// Import first in isolated test modules to select the same runtime as the source CLI.
enableDevelopmentRuntime();
