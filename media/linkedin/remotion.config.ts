import { Config } from "@remotion/cli/config";
import { existsSync } from "node:fs";

// Prefer installed Chrome on macOS. Other platforms use Remotion's browser.
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (process.env.REMOTION_BROWSER_EXECUTABLE) {
  Config.setBrowserExecutable(process.env.REMOTION_BROWSER_EXECUTABLE);
} else if (process.platform === "darwin" && existsSync(chrome)) {
  Config.setBrowserExecutable(chrome);
}
