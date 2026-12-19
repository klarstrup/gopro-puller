#!/usr/bin/env bun

import { copyFile } from "copy-file";
import ffmpeg from "fluent-ffmpeg";
import type { Stats } from "fs";
import inquirer from "inquirer";
import Multiprogress from "multi-progress";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const sessionName = `2026-12-11-Vulvatorious-Hotel-Cecil`;
//const destinationFolder = `~/Volumes/@klarstrup2/${sessionName}`;
const destinationFolder = `./${sessionName}`;

// How videos are written:
// - "hevc_videotoolbox": re-encode on the Mac's hardware encoder. Roughly a
//   quarter of the source size; ~7x realtime per 1080p30 video.
// - "copy": stream copy. Fastest and lossless, but output is as large as the
//   source footage.
const videoCodec: "hevc_videotoolbox" | "copy" = "hevc_videotoolbox";
// hevc_videotoolbox bitrate for 1080p30. Other formats scale by pixel rate
// (width × height × fps) to the power 0.75, since bigger frames and higher frame
// rates need fewer bits per pixel: 1080p60 ≈ 16.8, 4K30 ≈ 28 Mbit/s.
const hevcBitrateAt1080p30 = 10_000_000;

// `./index.ts --dry-run`: scan and pick as usual, then list what would be
// pulled where, and stop before writing anything.
const dryRun = process.argv.includes("--dry-run");

// For problems the user has to sort out, not bugs: the message alone reads
// better than a stack trace.
function stop(message: string): never {
  console.error(`\n${message}`);
  process.exit(1);
}

// Finds a box by its path from the top of an MP4 file, e.g. ["moov", "mvhd"],
// and returns where its contents start and end. Only touches box headers on
// the way, so it's far cheaper than spawning ffprobe per file.
async function findMp4Box(fh: fs.FileHandle, boxPath: string[]) {
  const buf = Buffer.alloc(16);
  let start = 0;
  let end = (await fh.stat()).size;

  for (const wanted of boxPath) {
    let found = false;
    for (let offset = start; offset + 8 <= end; ) {
      const { bytesRead } = await fh.read(buf, 0, 16, offset);
      if (bytesRead < 8) return null;
      let size = buf.readUInt32BE(0);
      let headerSize = 8;
      if (size === 1) {
        if (bytesRead < 16) return null;
        size = Number(buf.readBigUInt64BE(8));
        headerSize = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < headerSize) return null;

      if (buf.toString("latin1", 4, 8) === wanted) {
        [start, end] = [offset + headerSize, Math.min(offset + size, end)];
        found = true;
        break;
      }
      offset += size;
    }
    if (!found) return null;
  }
  return { start, end };
}

async function readMp4Duration(target: string): Promise<number | null> {
  const fh = await fs.open(target, "r");
  try {
    const mvhd = await findMp4Box(fh, ["moov", "mvhd"]);
    if (!mvhd) return null;
    const buf = Buffer.alloc(32);
    await fh.read(buf, 0, 32, mvhd.start);
    const version = buf[0];
    const timescale =
      version === 1 ? buf.readUInt32BE(20) : buf.readUInt32BE(12);
    const duration =
      version === 1 ? Number(buf.readBigUInt64BE(24)) : buf.readUInt32BE(16);
    return timescale ? duration / timescale : null;
  } finally {
    await fh.close();
  }
}

// A text entry in GPMF data, with everything but letters and digits removed.
// A GPMF entry is a 4-byte key, a type byte, a size byte and a 2-byte repeat
// count, followed by size × repeat bytes of data.
function gpmfText(gpmf: Buffer, key: string): string | undefined {
  const at = gpmf.indexOf(key);
  if (at < 0 || at + 8 > gpmf.length) return undefined;
  const end = at + 8 + gpmf[at + 5] * gpmf.readUInt16BE(at + 6);
  const text = gpmf
    .toString("latin1", at + 8, Math.min(end, gpmf.length))
    .replace(/[^a-zA-Z0-9]/g, "");
  return text || undefined;
}

// The camera model (MINF, "HERO8 Black" → "HERO8Black") and serial number
// (CASN), from the GPMF settings GoPros (HERO6 and later) write into the file
// header. Reading them from there is far cheaper than from the telemetry.
async function readGoProHeader(
  target: string,
): Promise<{ model?: string; serial?: string }> {
  const fh = await fs.open(target, "r");
  try {
    const box = await findMp4Box(fh, ["moov", "udta", "GPMF"]);
    if (!box) return {};
    const gpmf = Buffer.alloc(Math.min(box.end - box.start, 1_000_000));
    await fh.read(gpmf, 0, gpmf.length, box.start);
    return { model: gpmfText(gpmf, "MINF"), serial: gpmfText(gpmf, "CASN") };
  } finally {
    await fh.close();
  }
}

const getDuration = async (target: string): Promise<number> =>
  (await readMp4Duration(target).catch(() => null)) ??
  (await ffprobeDuration(target));

const ffprobeDuration = (target: string): Promise<number> =>
  new Promise((resolve, reject) =>
    execFile(
      "ffprobe",
      ["-i", target, "-print_format", "json", "-show_format"],
      (err, stdout, stderr) => {
        if (err) {
          if (err.code === "ENOENT") {
            reject(err);
          } else {
            reject(new Error(stderr.trim()));
          }
        } else {
          resolve(Number(JSON.parse(stdout).format.duration));
        }
      },
    ),
  );

const probeVideoStream = (
  target: string,
): Promise<{ width: number; height: number; fps: number }> =>
  new Promise((resolve, reject) =>
    execFile(
      "ffprobe",
      [
        ...["-v", "error", "-select_streams", "v:0"],
        ...["-show_entries", "stream=width,height,avg_frame_rate"],
        ...["-of", "json", target],
      ],
      (err, stdout, stderr) => {
        if (err) return reject(err.code === "ENOENT" ? err : new Error(stderr.trim()));
        const { width, height, avg_frame_rate } = JSON.parse(stdout).streams[0];
        const [num, den = 1] = String(avg_frame_rate).split("/").map(Number);
        resolve({ width, height, fps: num / den });
      },
    ),
  );

// GoPro telemetry (GPS, gyro, accelerometer…) lives in a data stream tagged
// `gpmd`, at an index that varies by model. Undefined when there is none (Nikon).
const findTelemetryStream = (target: string): Promise<number | undefined> =>
  new Promise((resolve, reject) =>
    execFile(
      "ffprobe",
      [
        ...["-v", "error"],
        ...["-show_entries", "stream=index,codec_tag_string"],
        ...["-of", "json", target],
      ],
      (err, stdout, stderr) => {
        if (err) return reject(err.code === "ENOENT" ? err : new Error(stderr.trim()));
        const streams: { index: number; codec_tag_string: string }[] =
          JSON.parse(stdout).streams;
        resolve(streams.find((s) => s.codec_tag_string === "gpmd")?.index);
      },
    ),
  );

async function hevcBitrateFor(video: {
  chapterFilePaths: string[];
  totalSize: number;
  totalDuration: number;
}) {
  const { width, height, fps } = await probeVideoStream(
    video.chapterFilePaths[0],
  );
  const pixelRateVs1080p30 = (width * height * fps) / (1920 * 1080 * (30000 / 1001));
  const scaled = hevcBitrateAt1080p30 * pixelRateVs1080p30 ** 0.75;
  // Never encode above the source's own bitrate; that only wastes space.
  const sourceBitrate = (video.totalSize * 8) / video.totalDuration;
  return Math.round(Math.min(scaled, sourceBitrate));
}

function timemarkToSeconds(timemark: string) {
  if (typeof timemark === "number") return timemark;

  if (!timemark.includes(":") && timemark.indexOf(".") >= 0) {
    return Number(timemark);
  }

  var parts = timemark.split(":");

  // add seconds
  var secs = Number(parts.pop());

  if (parts.length) {
    // add minutes
    secs += Number(parts.pop()) * 60;
  }

  if (parts.length) {
    // add hours
    secs += Number(parts.pop()) * 3600;
  }

  return secs;
}

function secondsToTimemark(seconds: number) {
  const pad = (num: number) => (num < 10 ? `0${num}` : num);

  const H = pad(Math.floor(seconds / 3600));
  const i = pad(Math.floor((seconds % 3600) / 60));
  const s = pad(seconds % 60);

  return `${H}:${i}:${s}`;
}

// The camera model, from the device name (DVNM) in the GoPro telemetry, with
// everything but letters and digits removed: "HERO10 Black" → "HERO10Black".
// For files whose header doesn't say (GoPros before HERO6).
async function getDeviceNameFromFile(videoPath: string): Promise<string> {
  const telemetryStream = await findTelemetryStream(videoPath);
  if (telemetryStream === undefined) {
    throw new Error("it has no telemetry stream");
  }

  return new Promise<string>((resolve, reject) => {
    const ffmpegCommand = ffmpeg(videoPath)
      .outputOptions([
        "-codec copy",
        `-map 0:${telemetryStream}`,
        "-f rawvideo",
      ])
      .on("error", reject);

    // GPMF entries are a 4-byte key, a type byte, a size byte and a 2-byte
    // repeat count, followed by size × repeat bytes of data. Chunks can split
    // an entry, so keep what has arrived until the whole name is there.
    let telemetry = Buffer.alloc(0);
    ffmpegCommand
      .pipe()
      .on("data", (chunk: Buffer) => {
        telemetry = Buffer.concat([telemetry, chunk]);
        const at = telemetry.indexOf("DVNM");
        if (at < 0 || at + 8 > telemetry.length) return;
        const end = at + 8 + telemetry[at + 5] * telemetry.readUInt16BE(at + 6);
        if (end > telemetry.length) return;

        ffmpegCommand.kill("SIGKILL");
        resolve(
          telemetry
            .toString("latin1", at + 8, end)
            .replace(/[^a-zA-Z0-9]/g, ""),
        );
      })
      .on("end", () => reject(new Error("its telemetry has no device name")));
  });
}

const run = (command: string, args: string[]) =>
  new Promise<string>((resolve, reject) =>
    execFile(command, args, (err, stdout) => (err ? reject(err) : resolve(stdout))),
  );

type UsbDevice = {
  _name: string;
  location_id?: string;
  device_speed?: string;
  Media?: { bsd_name?: string }[];
  _items?: UsbDevice[];
};

const usbSpeeds: Record<string, string> = {
  super_speed_plus: "USB 3 (10 Gbit/s)",
  super_speed: "USB 3",
  high_speed: "USB 2",
  full_speed: "USB 1",
};

// "0x02140000 / 7": after the bus byte, each hex digit is the port number at
// one tier of hubs, so the last non-zero digit is the port the reader is in.
function usbPort(locationId = "") {
  const route = (parseInt(locationId, 16) & 0xffffff)
    .toString(16)
    .padStart(6, "0")
    .replace(/0+$/, "");
  if (!route) return undefined;
  return `${route.length > 1 ? "hub " : ""}port ${route.at(-1)}`;
}

// Which physical reader each volume's card sits in, e.g. "built-in SD slot" or
// "MXT USB Device, hub port 4, USB 2". Looked up up front: once a card drops off
// the bus its device is gone, and so is any way to tell which reader it was.
async function describeCardReaders(volumes: string[]) {
  const usbDeviceByDisk = new Map<string, UsbDevice>();
  const walk = (devices: UsbDevice[] = []) => {
    for (const device of devices) {
      for (const media of device.Media ?? []) {
        if (media.bsd_name) usbDeviceByDisk.set(media.bsd_name, device);
      }
      walk(device._items);
    }
  };
  walk(
    await run("system_profiler", ["SPUSBDataType", "-json"])
      .then((json) => JSON.parse(json).SPUSBDataType)
      .catch(() => []),
  );

  return new Map(
    await Promise.all(
      volumes.map(async (volume) => {
        const info = await run("diskutil", ["info", `/Volumes/${volume}`]).catch(
          () => "",
        );
        const field = (name: string) =>
          info.match(new RegExp(`^\\s*${name}:\\s*(.+)$`, "m"))?.[1].trim();

        const usbDevice = usbDeviceByDisk.get(field("Part of Whole") ?? "");
        const description = usbDevice
          ? [
              usbDevice._name.trim(),
              usbPort(usbDevice.location_id),
              usbSpeeds[usbDevice.device_speed ?? ""],
            ]
              .filter(Boolean)
              .join(", ")
          : field("Protocol") === "Secure Digital" &&
              field("Device Location") === "Internal"
            ? "built-in SD slot"
            : field("Device / Media Name");
        return [volume, description] as const;
      }),
    ),
  );
}

const allVolumes = await fs.readdir(`/Volumes/`);
const readerByVolume = await describeCardReaders(allVolumes);
const { selectedVolumes } = await inquirer.prompt<{
  selectedVolumes: string[];
}>([
  {
    type: "checkbox",
    name: "selectedVolumes",
    message: "Pick volumes to pull videos from",
    choices: allVolumes.map((volume) => ({
      name: readerByVolume.get(volume)
        ? `${volume}  (${readerByVolume.get(volume)})`
        : volume,
      value: volume,
      checked: volume.startsWith("Untitled"),
    })),
  },
]);

const multi = new Multiprogress();
console.time("Total time");
console.time("Scan time");
console.log("Scanning for videos...");
const videosByVolume: Record<
  string,
  {
    volume: string;
    chapterFilePaths: string[];
    cameraName: string;
    isGoPro: boolean;
    lastModified: number;
    // Recording span, worked out from file times once durations are known.
    start: Date;
    end: Date;
    vidNumber?: number;
    totalDuration: number;
    totalSize: number;
    // Tells apart two cameras of the same model; GoPro only.
    cameraSerial?: string;
    // Chapter numbers absent from the run 1, 2, 3… of those found; GoPro only.
    missingChapters: number[];
  }[]
> = {};
// Chapters of the same video share a camera, so only probe one of them. Caching
// the promise (not the result) dedupes probes that are still in flight.
const cameraByVideo = new Map<
  string,
  Promise<{ name: string; serial?: string }>
>();
await Promise.all(
  selectedVolumes.map(async (volume) => {
    if (!videosByVolume[volume]) videosByVolume[volume] = [];

    // A volume that isn't a camera card has no DCIM folder; it ends up with no
    // videos and is reported below.
    const dcimEntries = await fs
      .readdir(`/Volumes/${volume}/DCIM`, { withFileTypes: true })
      .catch(() => []);

    await Promise.all(
      dcimEntries
        // Cameras start a new numbered folder (100GOPRO, 101GOPRO, 102GOPRO…)
        // every 999 files or so; footage can be in any of them.
        .filter((entry) => entry.isDirectory() && /^\d{3}/.test(entry.name))
        .map(async ({ name: dir }) =>
          Promise.all(
            (await fs.readdir(`/Volumes/${volume}/DCIM/${dir}`))
              .filter((fileName) => fileName.endsWith(".MP4"))
              .map(async (fileName) => {
                const filePath = `/Volumes/${volume}/DCIM/${dir}/${fileName}`;
                const stats = await fs.stat(filePath);

                let [, vidNumber] =
                  fileName.match(/\d{2}(\d{4})/)?.map(Number) || [];

                let cameraName = "NikonZ30";
                let cameraSerial: string | undefined;
                if (dir.includes("GOPRO")) {
                  const key = `${volume}/${vidNumber ?? filePath}`;
                  let camera = cameraByVideo.get(key);
                  if (!camera) {
                    camera = (async () => {
                      const { model, serial } = await readGoProHeader(
                        filePath,
                      ).catch(() => ({ model: undefined, serial: undefined }));
                      const name =
                        model ??
                        // Still pull a video whose model can't be read, just
                        // under a generic name.
                        (await getDeviceNameFromFile(filePath).catch((error) => {
                          console.warn(
                            `Warning: Can't tell which GoPro recorded ${filePath} ` +
                              `(${error instanceof Error ? error.message : error}); ` +
                              `calling it "GoPro".`,
                          );
                          return "GoPro";
                        }));
                      return { name, serial };
                    })();
                    cameraByVideo.set(key, camera);
                  }
                  ({ name: cameraName, serial: cameraSerial } = await camera);
                }

                if (cameraName === "NikonZ30") {
                  [, vidNumber] =
                    fileName.match(/DSC_(\d{4})/)?.map(Number) || [];
                }

                if (
                  !videosByVolume[volume].some((v) => v.vidNumber === vidNumber)
                ) {
                  videosByVolume[volume].push({
                    volume,
                    chapterFilePaths: [],
                    cameraName,
                    isGoPro: dir.includes("GOPRO"),
                    lastModified: 0,
                    start: new Date(0),
                    end: new Date(0),
                    vidNumber,
                    totalDuration: 0,
                    totalSize: 0,
                    cameraSerial,
                    missingChapters: [],
                  });
                }

                const video = videosByVolume[volume].find(
                  (v) => v.vidNumber === vidNumber,
                )!;
                video.chapterFilePaths.push(filePath);
                video.totalSize += stats.size;
                video.lastModified = Math.max(video.lastModified, stats.mtimeMs);
              }),
          ),
        ),
    );
  }),
);
console.timeEnd("Scan time");

console.time("Getting video durations");
// A chapter that can't be read (say, recording cut off by a dead battery and
// never repaired by the camera) leaves its video out with a warning, rather than
// stopping the scan or pulling the video with a piece missing.
await Promise.all(
  Object.keys(videosByVolume).map(async (volume) => {
    const unreadable = new Set<(typeof videosByVolume)[string][number]>();
    await Promise.all(
      videosByVolume[volume].map(async (video) => {
        const durations = await Promise.allSettled(
          video.chapterFilePaths.map(getDuration),
        );
        const failed = video.chapterFilePaths.filter(
          (_, i) => durations[i].status === "rejected",
        );
        if (failed.length) {
          console.warn(
            `Warning: Leaving out video ${video.vidNumber} on \`${volume}\`: ` +
              `can't read ${failed.join(", ")}.`,
          );
          unreadable.add(video);
          return;
        }
        video.totalDuration = durations.reduce(
          (sum, d) => sum + (d.status === "fulfilled" ? d.value : 0),
          0,
        );
      }),
    );
    videosByVolume[volume] = videosByVolume[volume].filter(
      (video) => !unreadable.has(video),
    );
  }),
);
Object.keys(videosByVolume).forEach((volume) => {
  for (const video of videosByVolume[volume]) {
    // GoPros stamp each chapter file with the time it *ended*; Nikon stamps the
    // time recording *started*. (The embedded creation_time is no better: some
    // GoPros write local time, others UTC.)
    const durationMs = video.totalDuration * 1000;
    const start = video.isGoPro
      ? video.lastModified - durationMs
      : video.lastModified;
    video.start = new Date(start);
    video.end = new Date(start + durationMs);

    // GoPro names chapters GX010012.MP4, GX020012.MP4…: chapter, then video
    // number. The join can't tell a chapter is missing, and the output would
    // still pass its length check (that's the sum of the chapters found), so
    // look for gaps here. (A missing *last* chapter can't be told from a
    // video that just ended there.)
    if (video.isGoPro) {
      const chapters = new Set(
        video.chapterFilePaths.map((p) =>
          Number(path.basename(p).match(/(\d{2})\d{4}\.MP4$/)?.[1]),
        ),
      );
      const lastChapter = Math.max(...chapters);
      for (let chapter = 1; chapter < lastChapter; chapter++) {
        if (!chapters.has(chapter)) video.missingChapters.push(chapter);
      }
      if (video.missingChapters.length) {
        console.warn(
          `Warning: Video ${video.vidNumber} on \`${volume}\` is missing ` +
            `chapter ${video.missingChapters.join(", ")} of ${lastChapter}; ` +
            `pulling it will leave a jump where that footage was.`,
        );
      }
    }
  }
  if (!videosByVolume[volume].length) {
    console.warn(`Warning: Disk \`${volume}\` has no videos on it.`);

    delete videosByVolume[volume];
  }
});
console.warn("");
console.timeEnd("Getting video durations");

// Preselect the latest shoot: the most recent video plus every video, on any
// card, that was rolling at the same time (give or take `shootGap` of clock
// drift between cameras). Test clips from a few minutes before and last week's
// leftovers stay unticked; tick them yourself if you want them. (Selecting two
// videos from one camera also changes the output names to include video numbers.)
const shootGap = 5 * 60 * 1000;
function latestShoot<T extends { start: Date; end: Date }>(videos: T[]) {
  let shoot: T[] = [];
  let shootEnd = -Infinity;
  for (const video of videos.toSorted((a, b) => +a.start - +b.start)) {
    if (+video.start > shootEnd + shootGap) shoot = [];
    shoot.push(video);
    shootEnd = Math.max(shootEnd, +video.end);
  }
  return shoot;
}
const formatTimestamp = (date: Date) =>
  date.toLocaleString("da-DK", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
const formatClock = (date: Date) =>
  date.toLocaleTimeString("da-DK", { hour: "2-digit", minute: "2-digit" });

const preselected = new Set(latestShoot(Object.values(videosByVolume).flat()));
if (preselected.size) {
  const shoot = [...preselected];
  const start = new Date(Math.min(...shoot.map((v) => +v.start)));
  const end = new Date(Math.max(...shoot.map((v) => +v.end)));
  console.log(
    `Preselected the latest shoot, ${formatTimestamp(start)}–${formatClock(end)}: ` +
      `${shoot.length} videos on ${new Set(shoot.map((v) => v.volume)).size} cards.`,
  );
}

const selections = await inquirer.prompt<
  Record<string, (typeof videosByVolume)[keyof typeof videosByVolume]>
>(
  Object.entries(videosByVolume).map(([volume, videos]) => ({
    type: "checkbox",
    name: volume,
    message: `Select videos to pull from ${volume}`,
    choices: videos
      .sort((a, b) => +b.start - +a.start)
      .map((v) => ({
        name: `Timestamp: ${formatTimestamp(v.start)}–${formatClock(v.end)}. Duration: ${secondsToTimemark(
          ~~v.totalDuration,
        )}. Camera: ${v.cameraName}${
          // The same last 4 digits that tell same-model cameras' files apart.
          v.cameraSerial ? ` (serial …${v.cameraSerial.slice(-4)})` : ""
        }. Vid No.: ${v.vidNumber}${
          v.missingChapters.length
            ? `. ⚠ Missing chapter ${v.missingChapters.join(", ")}`
            : ""
        }`,
        value: v,
        checked: preselected.has(v),
      })),
  })),
);
const selectedVideos = Object.values(selections).flat();
if (!selectedVideos.length) {
  console.log("No videos selected; nothing to pull.");
  process.exit(0);
}

// Two cameras of the same model would get the same name, so when the selection
// has more than one of a model, add the end of each camera's serial number:
// "HERO10Black-4067". The same camera gets the same name every session.
for (const [model, videos] of Map.groupBy(selectedVideos, (v) => v.cameraName)) {
  if (new Set(videos.map((v) => v.cameraSerial)).size < 2) continue;
  for (const video of videos) {
    video.cameraName = `${model}-${video.cameraSerial?.slice(-4) ?? "noserial"}`;
  }
}

const areThereMultipleVideosFromTheSameCamera = selectedVideos.some(
  ({ cameraName }, _, videos) =>
    videos.filter((v) => v.cameraName === cameraName).length > 1,
);

const destinationFileFor = ({
  cameraName,
  vidNumber,
}: (typeof selectedVideos)[number]) =>
  areThereMultipleVideosFromTheSameCamera
    ? `${destinationFolder}/${sessionName}-${cameraName}-${vidNumber}.MP4`
    : `${destinationFolder}/${sessionName}-${cameraName}.MP4`;

// Names can still clash: one camera's footage on two freshly formatted cards
// both starts at video 1, and cameras without a readable serial (Nikons, GoPros
// before HERO6) can't be told apart. Both cards are pulled at once, so the two
// videos would overwrite each other. Refuse rather than guess which to rename.
const clashes = [...Map.groupBy(selectedVideos, destinationFileFor)].filter(
  ([, videos]) => videos.length > 1,
);
if (clashes.length) {
  stop(
    `These videos would be saved under the same name:\n` +
      clashes
        .map(
          ([file, videos]) =>
            `- ${path.basename(file)}: ` +
            videos
              .map((v) => `video ${v.vidNumber} on \`${v.volume}\``)
              .join(", "),
        )
        .join("\n") +
      `\nPull one of each pair in a separate run with a different sessionName.`,
  );
}

// Measured up front for the space estimate. A card can drop off while you sit
// at the picker, so a video that can't be measured now is estimated at its full
// source size and measured again when its turn comes; if its card is still
// gone then, it fails like any other video, with the "replug it" message,
// instead of taking every other card down with it.
const hevcBitrateByVideo = new Map(
  videoCodec === "hevc_videotoolbox"
    ? await Promise.all(
        selectedVideos.map(
          async (video) =>
            [video, await hevcBitrateFor(video).catch(() => undefined)] as const,
        ),
      )
    : [],
);

// Audio is stream copied; GoPro AAC is ~190 kbit/s, Nikon ~256 kbit/s.
const audioBitrateAllowance = 320_000;
const estimatedOutputSize = (video: (typeof selectedVideos)[number]) => {
  const videoBitrate = hevcBitrateByVideo.get(video);
  if (videoBitrate === undefined) return video.totalSize;
  return Math.min(
    video.totalSize,
    ((videoBitrate + audioBitrateAllowance) * video.totalDuration) / 8,
  );
};

// Check that everything fits before writing anything instead of dying with
// ENOSPC halfway through. An existing destination file is overwritten (or
// skipped as done), so only the difference still has to fit.
const bytesNeeded = (
  await Promise.all(
    selectedVideos.map(async (video) => {
      const existing = await fs
        .stat(destinationFileFor(video))
        .catch(() => null);
      return Math.max(0, estimatedOutputSize(video) - (existing?.size ?? 0));
    }),
  )
).reduce((a, b) => a + b, 0);
// The folder may not exist yet (it's created only once there's something to
// write), so measure the disk it will be on.
const { bavail, bsize } = await fs
  .statfs(destinationFolder)
  .catch(() => fs.statfs(path.dirname(destinationFolder)));
const bytesFree = bavail * bsize;
const GB = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
if (bytesNeeded > bytesFree) {
  stop(
    `Not enough space in ${destinationFolder}: need ${GB(bytesNeeded)}, ` +
      `${GB(bytesFree)} free (${GB(bytesNeeded - bytesFree)} short).`,
  );
}

if (dryRun) {
  console.log(`Dry run: would pull to ${destinationFolder} with ${videoCodec}:`);
  for (const video of selectedVideos) {
    console.log(
      `- video ${video.vidNumber} on \`${video.volume}\` → ` +
        `${path.basename(destinationFileFor(video))} (~${GB(estimatedOutputSize(video))})`,
    );
  }
  console.log(
    `~${GB(bytesNeeded)} needed, ${GB(bytesFree)} free. Nothing written.`,
  );
  process.exit(0);
}

console.time("Copy/Concatenate time");
console.log(`Creating destination folder ${destinationFolder}...`);
await fs.mkdir(destinationFolder, { recursive: true });

console.log(
  `Pulling videos to ${destinationFolder} with ${videoCodec} ` +
    `(~${GB(bytesNeeded)} of ${GB(bytesFree)} free)...`,
);

// Give the output the source's file date, so Finder sorts and shows it by when
// it was shot rather than when it was pulled.
const keepFileDate = (
  video: (typeof selectedVideos)[number],
  destinationFile: string,
) =>
  fs.utimes(destinationFile, new Date(), new Date(video.lastModified));

// Returns whether the video was already there; reports progress as a fraction.
const pullVideo = async (
  video: (typeof selectedVideos)[number],
  onProgress: (fraction: number) => void,
): Promise<"skipped" | "pulled"> => {
  const { chapterFilePaths, totalDuration } = video;
  const destinationFile = destinationFileFor(video);
  // Written under this name and renamed once complete, so a file under the
  // final name is always a finished one, even after a crash or Ctrl-C.
  const partialFile = `${destinationFile}.partial`;
  // Undefined means stream copy. Measured again if it couldn't be up front.
  const hevcBitrate =
    videoCodec === "hevc_videotoolbox"
      ? (hevcBitrateByVideo.get(video) ?? (await hevcBitrateFor(video)))
      : undefined;

  const destinationStat: Stats | null = await fs
    .stat(destinationFile)
    .catch(() => null);

  // A single chapter in copy mode is just a file copy; no ffmpeg needed.
  if (hevcBitrate === undefined && chapterFilePaths.length === 1) {
    const onlyVideo = chapterFilePaths[0];
    const sourceStat = await fs.stat(onlyVideo);

    if (destinationStat && sourceStat.size <= destinationStat.size) {
      console.log(
        `Already copied ${destinationFile.replace(
          destinationFolder + "/",
          "",
        )}`,
      );
      return "skipped";
    }

    const bar = multi.newBar(
      `Copying ${destinationFile.replace(
        destinationFolder + "/",
        "",
      )} [:bar] :percent :etas`,
      { total: sourceStat.size },
    );

    try {
      await copyFile(onlyVideo, partialFile, {
        onProgress: ({ writtenBytes, size }) => {
          bar.update(writtenBytes / size);
          onProgress(writtenBytes / size);
        },
      });
      await fs.rename(partialFile, destinationFile);
      await keepFileDate(video, destinationFile);
      return "pulled";
    } finally {
      await fs.rm(partialFile, { force: true });
    }
  }

  if (destinationStat) {
    // A partially written file has no moov box, so treat probe failure as
    // "not done" rather than aborting every other copy.
    const destinationDuration = await getDuration(destinationFile).catch(
      () => 0,
    );

    if (Math.abs(destinationDuration - totalDuration) < 1) {
      console.log(
        `Already pulled ${destinationFile.replace(
          destinationFolder + "/",
          "",
        )}`,
      );
      return "skipped";
    }
  }

  // Join chapters with the concat *demuxer*, which feeds them to one output as a
  // single continuous input. (fluent-ffmpeg's mergeToFile uses the concat
  // *filter* instead, which forces a software re-encode.)
  const sortedChapters = chapterFilePaths.toSorted();
  // The concat demuxer exposes the first chapter's streams, so find it there.
  const telemetryStream = await findTelemetryStream(sortedChapters[0]);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gopro-puller-"));
  const listFile = path.join(tmpDir, "chapters.txt");
  await fs.writeFile(
    listFile,
    sortedChapters
      .map((p) => `file '${p.replaceAll("'", "'\\''")}'`)
      .join("\n"),
  );

  const buildCommand = () =>
    ffmpeg()
      .input(listFile)
      .inputOptions([
        "-f concat",
        "-safe 0",
        // Hardware decoding: same speed (the encoder is the bottleneck) but far
        // less CPU, which matters with one encode running per card.
        ...(hevcBitrate === undefined ? [] : ["-hwaccel videotoolbox"]),
      ])
      .outputOptions([
        "-map 0:v:0",
        "-map 0:a:0?",
        ...(telemetryStream === undefined ? [] : [`-map 0:${telemetryStream}`]),
        ...(hevcBitrate === undefined
          ? ["-c copy"]
          : [
              "-c:v hevc_videotoolbox",
              `-b:v ${hevcBitrate}`,
              // QuickTime/Finder only play HEVC in MP4 when it's tagged hvc1.
              "-tag:v hvc1",
              "-c:a copy",
              "-c:d copy",
            ]),
        // The concat demuxer drops the chapters' own metadata, recording date
        // included. Use the start time worked out from file times, which is
        // correct where the cameras' embedded creation_time isn't (see above).
        `-metadata creation_time=${video.start.toISOString()}`,
      ])
      // The .partial name doesn't tell ffmpeg what to write, so say it.
      .format("mp4")
      .output(partialFile);

  if (process.env.DEBUG) {
    console.log("ffmpeg " + buildCommand()._getArguments().join(" "));
  }

  const label = destinationFile.replace(destinationFolder + "/", "");
  const verb =
    hevcBitrate === undefined
      ? "Concatenating"
      : `Encoding @ ${(hevcBitrate / 1e6).toFixed(1)} Mbit/s`;
  const maxAttempts = 2;

  try {
    for (let attempt = 1; ; attempt++) {
      let bar: ProgressBar;
      const ffmpegLog = await new Promise<string>((resolve, reject) =>
        buildCommand()
          .on("start", () => {
            bar = multi.newBar(
              `${attempt > 1 ? `(attempt ${attempt}) ` : ""}${verb} ${label} [:bar] :percent :etas`,
              { total: totalDuration },
            );
          })
          .on("progress", ({ timemark }) => {
            const fraction = Math.min(
              1,
              timemarkToSeconds(timemark) / totalDuration,
            );
            if (!bar.complete) bar.update(fraction);
            onProgress(fraction);
          })
          .on("end", (_stdout: string | null, stderr: string | null) =>
            resolve(stderr ?? ""),
          )
          .on("error", (err: Error, _stdout: string | null, stderr: string | null) =>
            reject(new Error(`${label}: ${err.message}\n${logTail(stderr)}`)),
          )
          .run(),
      );

      // ffmpeg treats a read error on its input (e.g. a card reader hiccup) as
      // the end of the input: it finalizes a truncated file and exits 0. So a
      // clean exit proves nothing; check that the output is actually complete.
      const outputDuration = await getDuration(partialFile).catch(() => 0);
      if (Math.abs(outputDuration - totalDuration) < 1) {
        await fs.rename(partialFile, destinationFile);
        await keepFileDate(video, destinationFile);
        bar!.update(1);
        bar!.complete = true;
        return "pulled";
      }

      const problem =
        `${label}: ffmpeg stopped at ${secondsToTimemark(~~outputDuration)} ` +
        `of ${secondsToTimemark(~~totalDuration)}.\n${logTail(ffmpegLog)}`;
      if (attempt >= maxAttempts) throw new Error(problem);
      console.warn(`\n${problem}\nRetrying...`);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(partialFile, { force: true });
  }
};

// The interesting part of an ffmpeg log: its `[component] message` lines,
// without the indented stream info or the progress lines.
function logTail(log: string | null) {
  return (log ?? "")
    .split("\n")
    .filter((line) => line.startsWith("["))
    .slice(-8)
    .map((line) => `  | ${line}`)
    .join("\n");
}

// Each card reader is its own bottleneck: parallel streams off one card just
// interleave reads without adding throughput, so go card-parallel but
// video-sequential. Files finish one after another instead of all at the end.
// A failed video doesn't stop the others; failures are listed at the end.
const selectedVideosByVolume = Map.groupBy(selectedVideos, (v) => v.volume);
const failures: string[] = [];

// Overall progress, counted in bytes of source footage: a fair measure of work
// whether copying (I/O-bound) or encoding (time tracks pixel rate, as does the
// source bitrate). Videos that turn out to be done already, or that fail, drop
// out of the total.
const cards = [...selectedVideosByVolume.values()].map((videos) => ({
  videos,
  total: videos.reduce((sum, v) => sum + v.totalSize, 0),
  done: 0,
  startedAt: Date.now(),
}));
const overallBar = multi.newBar("All videos [:bar] :percent  :remaining", {
  total: 1000,
  width: 40,
});
const formatDuration = (seconds: number) => {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}h ${pad(m)}m` : m ? `${m}m ${pad(s)}s` : `${s}s`;
};
let lastOverallRender = 0;
const renderOverall = (force = false) => {
  if (overallBar.complete || (!force && Date.now() - lastOverallRender < 500)) {
    return;
  }
  lastOverallRender = Date.now();
  const total = cards.reduce((sum, card) => sum + card.total, 0);
  const done = cards.reduce((sum, card) => sum + card.done, 0);
  // Cards run in parallel, so the end is whenever the slowest card finishes,
  // each at the pace it has managed so far.
  const secondsLeft = Math.max(
    0,
    ...cards
      .filter((card) => card.total > card.done)
      .map((card) => {
        const bytesPerSecond =
          card.done / ((Date.now() - card.startedAt) / 1000);
        return (card.total - card.done) / bytesPerSecond;
      }),
  );
  overallBar.update(total ? Math.min(1, done / total) : 1, {
    remaining: Number.isFinite(secondsLeft)
      ? `${formatDuration(secondsLeft)} left (done ~${formatClock(
          new Date(Date.now() + secondsLeft * 1000),
        )})`
      : "estimating...",
  });
};
renderOverall(true);

await Promise.all(
  cards.map(async (card) => {
    for (const video of card.videos) {
      const doneBefore = card.done;
      try {
        const result = await pullVideo(video, (fraction) => {
          card.done = doneBefore + fraction * video.totalSize;
          renderOverall();
        });
        if (result === "skipped") card.total -= video.totalSize;
        card.done = doneBefore + (result === "pulled" ? video.totalSize : 0);
      } catch (error) {
        card.total -= video.totalSize;
        card.done = doneBefore;
        // A card that vanished mid-read (flaky reader, loose plug, hub power)
        // is the usual cause, so say which physical reader to go replug.
        const cardGone = await fs
          .readdir(`/Volumes/${video.volume}/DCIM`)
          .then(() => false, () => true);
        const reader = `${video.volume} in ${readerByVolume.get(video.volume) ?? "unknown reader"}`;
        const message =
          (error instanceof Error ? error.message : String(error)) +
          (cardGone
            ? `\n  Card ${reader} disconnected. Replug it (ideally into another reader or port) and rerun.`
            : `\n  Card: ${reader}.`);
        failures.push(message);
        console.error(`\nFailed: ${message}`);
      } finally {
        renderOverall(true);
      }
    }
  }),
);

console.timeEnd("Copy/Concatenate time");
console.timeEnd("Total time");

if (failures.length) {
  console.error(
    `\n${failures.length} of ${selectedVideos.length} videos failed ` +
      `(details above; rerun to retry just those):\n` +
      failures
        .map((message) => {
          const lines = message.split("\n");
          return `- ${lines[0]}\n${lines.at(-1)}`; // what failed + which card
        })
        .join("\n"),
  );
  process.exitCode = 1;
}
