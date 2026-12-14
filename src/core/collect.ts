import { readFile } from "node:fs/promises";
import { err, ok, Result } from "neverthrow";
import { type UseR2Client } from "../r2";
import { type Config, ParserUtils } from "../utils";

export const collectReports = async (
  client: UseR2Client,
  config: Config,
  reportPaths: string[],
): Promise<Result<string, string>> => {
  if (reportPaths.length === 0) {
    return err("At least one report path is required");
  }

  const messages: string[] = [];

  for (const reportPath of reportPaths) {
    const contents = await readFile(reportPath, "utf8");
    const result = ParserUtils.jsonReport(contents, reportPath, config.reportId);

    if (result.isErr()) return err(result.error);

    const { id } = result.value;
    const key = await client.uploadTemporaryReport(id, JSON.stringify(result.value));
    if (key.isErr()) return err(key.error);

    messages.push(`Collected JSON report ${id} at ${key.value}`);
  }

  return ok(messages.join("\n"));
};
