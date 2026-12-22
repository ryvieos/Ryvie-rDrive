import sharp from "sharp";

// Types déduits des fonctions : sharp 0.35 n'expose plus son espace de noms
// de types avec cet import (esModuleInterop).
type SharpOutputInfo = Awaited<ReturnType<ReturnType<typeof sharp>["toFile"]>>;
type SharpMetadata = Awaited<ReturnType<ReturnType<typeof sharp>["metadata"]>>;
import { cleanFiles, getTmpFile } from "../../../../../utils/files";
import { PreviewMessageQueueRequest, ThumbnailResult } from "../../../types";
import { logger } from "../../../../../core/platform/framework/logger";

export async function generatePreview(
  inputPaths: string[],
  options: PreviewMessageQueueRequest["output"],
): Promise<{
  output: ThumbnailResult[];
  done: boolean;
  error?: string;
}> {
  const output: ThumbnailResult[] = [];

  for (const inputPath of inputPaths) {
    let result: SharpOutputInfo;
    const outputPath = getTmpFile();
    try {
      const inputMetadata = await sharp(inputPath).metadata();
      const outputFormat = computeNewFormat(inputMetadata, options);

      result = await sharp(inputPath).rotate().resize(outputFormat).toFile(outputPath);
      output.push({
        path: outputPath,
        width: result.width,
        height: result.height,
        type: "image/png",
        size: result.size,
      });
    } catch (error) {
      logger.info(`sharp cant process ${error}`);
      cleanFiles([outputPath]);
      throw Error("Can't resize thumnail with Sharp");
    }
  }

  return {
    output,
    done: true,
  };
}

function computeNewFormat(
  inputMetadata: SharpMetadata,
  options?: PreviewMessageQueueRequest["output"],
): { width: number; height: number } {
  const maxOutputWidth = options?.width || 600;
  const maxOutputHeight = options?.height || 400;
  const inputWidth = inputMetadata.width;
  const inputHeight = inputMetadata.height;
  const scale = Math.max(inputWidth / maxOutputWidth, inputHeight / maxOutputHeight);
  return { width: Math.round(inputWidth / scale), height: Math.round(inputHeight / scale) };
}
