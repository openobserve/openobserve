import { version } from "echarts/core"; //lib/echarts";

export const ecVer = version.split(".");

export function v2Equal(a, b) {
  return a && b && a[0] === b[0] && a[1] === b[1];
}
