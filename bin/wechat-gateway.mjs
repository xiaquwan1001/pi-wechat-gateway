#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { forward } from "./forward.mjs";

await forward("wechat-gateway");
