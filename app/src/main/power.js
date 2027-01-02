const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { testVar } = require("./dev");

const SLEEP_CMD =
  "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)";

// save stores the downloads before Windows goes down, and quit gets the error when Windows refuses to.
function realPower({ save, quit } = {}) {
  let blockerId = null;

  function recordFake(action) {
    const file = testVar("DOWNY_FAKE_POWER");
    if (!file) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${action} ${new Date().toISOString()}\n`);
    return true;
  }

  return {
    sleep() {
      if (recordFake("sleep")) return;
      // rundll32 SetSuspendState hibernates when hibernation is enabled; Forms.SetSuspendState requests S3/modern sleep.
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", SLEEP_CMD],
        { windowsHide: true },
        () => {},
      );
    },

    async shutdown() {
      if (recordFake("shutdown")) return;
      await save();
      execFile("shutdown", ["/s", "/t", "0"], { windowsHide: true }, (err) => quit(err));
    },

    keepAwake(on) {
      if (!on && blockerId === null) return;
      // In plain Node, requiring the Electron package can download the runtime.
      if (!process.versions.electron) return;
      const { powerSaveBlocker } = require("electron");
      if (on) {
        if (blockerId === null) blockerId = powerSaveBlocker.start("prevent-app-suspension");
      } else {
        if (powerSaveBlocker.isStarted(blockerId)) powerSaveBlocker.stop(blockerId);
        blockerId = null;
      }
    },
  };
}

module.exports = { realPower };
