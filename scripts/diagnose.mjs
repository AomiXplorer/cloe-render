#!/usr/bin/env node
/** Prints the same report as GET /api/diagnostics?deep=1, straight from the box. */
import { diagnose } from "../src/diagnostics.mjs";

const report = await diagnose({ deep: true, templateId: process.argv[2] ?? "68" });
console.log(JSON.stringify(report, null, 2));
