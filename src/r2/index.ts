import {
  BucketAlreadyOwnedByYou,
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  waitUntilBucketExists,
} from "@aws-sdk/client-s3";
import { err, ok, Result } from "neverthrow";
import { safeRequireEnv, toErrorMessage } from "../utils";

type ListedObject = { key: string; modified: Date };

export type UseR2Client = ReturnType<typeof createR2Methods>;

type R2Options = {
  bucket: string;
  owner: string;
  repo: string;
  runId: string;
  attempt: string;
  name: string;
};

/** Temporary reports of a run: `head` for this change, `base` for a baseline generated in the run. */
export type Side = "head" | "base";

const createClient = () => {
  const accountId = safeRequireEnv("R2_ACCOUNT_ID");
  const accessKeyId = safeRequireEnv("R2_ACCESS_KEY_ID");
  const secretAccessKey = safeRequireEnv("R2_SECRET_ACCESS_KEY");

  if (accountId.isErr()) return err(accountId.error);
  if (accessKeyId.isErr()) return err(accessKeyId.error);
  if (secretAccessKey.isErr()) return err(secretAccessKey.error);

  return ok(
    new S3Client({
      region: "auto",
      endpoint: `https://${accountId.value}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: accessKeyId.value,
        secretAccessKey: secretAccessKey.value,
      },
    }),
  );
};

const ensureBucketExists = async (
  client: S3Client,
  bucket: string,
): Promise<Result<string, string>> => {
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return ok(bucket);
  } catch (error) {
    if (!(error instanceof S3ServiceException)) return err(toErrorMessage(error));

    const status = error.$metadata.httpStatusCode;
    if (status === 403) {
      return err(
        `Access denied to "${bucket}": it may belong to another account, or you lack permission.`,
      );
    }
    if (status !== 404) return err(toErrorMessage(error));
  }

  try {
    await client.send(
      new CreateBucketCommand({
        Bucket: bucket,
      }),
    );
  } catch (error) {
    if (!(error instanceof BucketAlreadyOwnedByYou)) return err(toErrorMessage(error));
  }

  await waitUntilBucketExists({ client, maxWaitTime: 60 }, { Bucket: bucket });

  return ok(bucket);
};

export const useR2Client = async (options: R2Options): Promise<Result<UseR2Client, string>> => {
  const clientResult = createClient();

  if (clientResult.isErr()) return err(clientResult.error);

  const client = clientResult.value;

  const doesExists = await ensureBucketExists(client, options.bucket);
  if (doesExists.isErr()) return err(doesExists.error);

  return ok(createR2Methods(client, options));
};

const createR2Methods = (client: S3Client, options: R2Options) => {
  const { bucket, owner, repo, runId, attempt, name } = options;

  const temporaryPrefix = `action-drift-guard/tmp/${owner}/${repo}/${name}/${runId}/${attempt}/`;

  const baselinePrefix = (branch: string) =>
    `action-drift-guard/${owner}/${repo}/${name}/${encodeURIComponent(branch)}/`;

  const baselineKey = (branch: string, sha: string) =>
    `${baselinePrefix(branch)}${sha}/merged.json`;

  const uploadTemporaryReport = async (
    side: Side,
    reportId: string,
    contents: string,
  ): Promise<Result<string, string>> => {
    const key = `${temporaryPrefix}${side}/${encodeURIComponent(reportId)}.json`;

    try {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: contents,
          ContentType: "application/json",
          IfNoneMatch: "*",
        }),
      );
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412) {
        return err(
          `Report id "${reportId}" was already collected (${side}) in this run; every report needs a unique id (see reportId)`,
        );
      }
      throw error;
    }

    return ok(key);
  };

  /** Lists the temporary reports of the run, of one side or of both. */
  const listTemporaryObject = async (side?: Side) => {
    return (await listObjects(`${temporaryPrefix}${side ? `${side}/` : ""}`)).map(({ key }) => key);
  };

  const deleteTemporaryObjects = async (keys: string[]) => await deleteObjects(keys);

  const uploadBaseline = async (branch: string, sha: string, contents: string): Promise<string> => {
    const key = baselineKey(branch, sha);
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: contents,
        ContentType: "application/json",
      }),
    );
    return key;
  };

  const pruneBaselines = async (branch: string, retention: number): Promise<void> => {
    const objects = await listObjects(baselinePrefix(branch));
    objects.sort((a, b) => b.modified.getTime() - a.modified.getTime());

    for (const object of objects.slice(retention)) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: object.key }));
    }
  };

  const latestBaseline = async (branch: string): Promise<ListedObject | undefined> => {
    const objects = await listObjects(baselinePrefix(branch));
    objects.sort((a, b) => b.modified.getTime() - a.modified.getTime());
    return objects.at(0);
  };

  /** Reads an object; ok(undefined) when there is none. */
  const readOptionalObject = async (key: string): Promise<Result<string | undefined, string>> => {
    try {
      return await readObject(key);
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) {
        return ok(undefined);
      }
      return err(toErrorMessage(error));
    }
  };

  /** Reads the baseline published for a commit of a branch; ok(undefined) when there is none. */
  const readBaseline = (branch: string, sha: string) =>
    readOptionalObject(baselineKey(branch, sha));

  /** The pull request target collect recorded, so that finalize compares with the same commit. */
  const targetKey = `${temporaryPrefix}target.json`;

  const uploadTarget = async (contents: string): Promise<void> => {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: targetKey,
        Body: contents,
        ContentType: "application/json",
      }),
    );
  };

  const readTarget = () => readOptionalObject(targetKey);

  const listObjects = async (prefix: string): Promise<ListedObject[]> => {
    let continuationToken: string | undefined;
    const objects: ListedObject[] = [];

    do {
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );

      for (const item of page.Contents ?? []) {
        if (item.Key && item.LastModified) {
          objects.push({ key: item.Key, modified: item.LastModified });
        }
      }
      continuationToken = page.NextContinuationToken;
    } while (continuationToken);

    return objects;
  };

  const readObject = async (key: string): Promise<Result<string, string>> => {
    const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!result.Body) return err(`S3 object has no body: ${key}`);
    return ok(await result.Body.transformToString("utf-8"));
  };

  const deleteObjects = async (keys: string[]): Promise<void> => {
    for (const key of keys) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    }
  };

  return {
    uploadTemporaryReport,
    uploadBaseline,
    pruneBaselines,
    latestBaseline,
    readBaseline,
    uploadTarget,
    readTarget,
    listTemporaryObject,
    deleteTemporaryObjects,
    readObject,
    temporaryPrefix,
  };
};
