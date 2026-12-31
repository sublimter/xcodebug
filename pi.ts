import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import xcodebug from "./index.ts";

export default function piExtension(pi: ExtensionAPI): void {
  xcodebug(pi, { backgroundTuiCommands: true });
}
