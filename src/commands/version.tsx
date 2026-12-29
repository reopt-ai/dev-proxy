import { Text, render } from "ink";
import { ExitOnRender } from "../cli/output.js";
import { currentVersion } from "../cli/version.js";

function Version() {
  return (
    <Text>
      <ExitOnRender />
      dev-proxy v{currentVersion}
    </Text>
  );
}

render(<Version />);
