import express from "express";
import { createClient } from "@supabase/supabase-js";
import { spawn } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const app = express();

app.use(express.json({ limit: "1mb" }));

const PORT = Number(process.env.PORT ?? 3000);
const RENDER_API_KEY = process.env.RENDER_API_KEY;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET ?? "assets";

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error(
    "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY"
  );
}

const supabase = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY
);

function requireAuth(req, res, next) {
  if (!RENDER_API_KEY) {
    return next();
  }

  const auth = req.header("authorization") ?? "";
  const token = auth.replace(/^Bearer\s+/i, "");

  if (token !== RENDER_API_KEY) {
    return res.status(401).json({
      error: "Unauthorized"
    });
  }

  next();
}

async function downloadFile(url, outputPath) {
  const res = await fetch(url);

  if (!res.ok || !res.body) {
    throw new Error(
      `Failed to download file: ${res.status}`
    );
  }

  await pipeline(
    res.body,
    createWriteStream(outputPath)
  );
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, {
      stdio: ["ignore", "ignore", "pipe"]
    });

    let stderr = "";

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();

      if (stderr.length > 10000) {
        stderr = stderr.slice(-10000);
      }
    });

    child.on("error", reject);

    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `ffmpeg exited with code ${code}\n${stderr}`
          )
        );
      }
    });
  });
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true
  });
});

app.post("/render", requireAuth, async (req, res) => {
  const {
    jobId,
    clipUrl,
    musicUrl,
    totalSeconds
  } = req.body ?? {};

  if (!jobId) {
    return res.status(400).json({
      error: "jobId required"
    });
  }

  if (!clipUrl) {
    return res.status(400).json({
      error: "clipUrl required"
    });
  }

  if (!musicUrl) {
    return res.status(400).json({
      error: "musicUrl required"
    });
  }

  if (!totalSeconds) {
    return res.status(400).json({
      error: "totalSeconds required"
    });
  }

  const workDir = await mkdtemp(
    join(tmpdir(), "ambient-render-")
  );

  try {
    const clipPath = join(workDir, "clip.mp4");
    const musicPath = join(workDir, "music.mp3");
    const outputPath = join(workDir, "output.mp4");

    await Promise.all([
      downloadFile(clipUrl, clipPath),
      downloadFile(musicUrl, musicPath)
    ]);

    await runFfmpeg([
      "-y",

      "-stream_loop",
      "-1",
      "-i",
      clipPath,

      "-stream_loop",
      "-1",
      "-i",
      musicPath,

      "-t",
      String(totalSeconds),

      "-map",
      "0:v:0",

      "-map",
      "1:a:0",

      "-c:v",
      "copy",

      "-c:a",
      "aac",

      "-b:a",
      "192k",

      "-shortest",

      "-movflags",
      "+faststart",

      outputPath
    ]);

    const fileBuffer = await readFile(outputPath);

    const storagePath =
      `ffmpeg-renders/${jobId}/final-${Date.now()}.mp4`;

    const { error: uploadError } =
      await supabase.storage
        .from(SUPABASE_BUCKET)
        .upload(storagePath, fileBuffer, {
          contentType: "video/mp4",
          upsert: true
        });

    if (uploadError) {
      throw uploadError;
    }

    const { data, error: signError } =
      await supabase.storage
        .from(SUPABASE_BUCKET)
        .createSignedUrl(
          storagePath,
          60 * 60 * 24 * 7
        );

    if (signError || !data?.signedUrl) {
      throw new Error(
        signError?.message ??
        "Failed to create signed URL"
      );
    }

    res.json({
      url: data.signedUrl
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      error:
        error instanceof Error
          ? error.message
          : "Unknown error"
    });
  } finally {
    await rm(workDir, {
      recursive: true,
      force: true
    });
  }
});

app.listen(PORT, () => {
  console.log(
    `FFmpeg worker running on port ${PORT}`
  );
});
