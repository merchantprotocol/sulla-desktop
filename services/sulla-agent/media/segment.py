#!/opt/sulla-media/venv/bin/python3
# Copyright (c) 2026 Praxeic Inc.
# SPDX-License-Identifier: GPL-2.0-or-later
"""Offline, frame-piped person segmentation for the Sulla agent image."""

from __future__ import annotations

import argparse
import json
import os
import re
import select
import subprocess
import sys
import tempfile
from fractions import Fraction
from pathlib import Path
from typing import BinaryIO

import numpy as np
from PIL import Image, ImageFilter
from ai_edge_litert.interpreter import Interpreter


class SegmentArgumentParser(argparse.ArgumentParser):
    """Turn argument errors into the CLI's single-line JSON error contract."""

    def error(self, message: str) -> None:
        raise ValueError(message)


class MediaProbe:
    """Read source dimensions and the nominal video frame rate via ffprobe."""

    MIN_FPS = Fraction(1)
    MAX_FPS = Fraction(120)
    DEFAULT_FPS = Fraction(30)

    def __init__(self, ffprobe: str) -> None:
        self.ffprobe = ffprobe

    def inspect(self, input_path: Path) -> tuple[int, int, Fraction]:
        command = [
            self.ffprobe,
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,avg_frame_rate,r_frame_rate",
            "-of",
            "json",
            str(input_path),
        ]
        try:
            result = subprocess.run(
                command,
                check=True,
                capture_output=True,
                text=True,
                timeout=30,
            )
            streams = json.loads(result.stdout).get("streams", [])
        except (OSError, subprocess.SubprocessError, json.JSONDecodeError) as error:
            raise RuntimeError(f"could not inspect input video: {error}") from error
        if not streams:
            raise ValueError("input has no video stream")

        stream = streams[0]
        try:
            width = int(stream["width"])
            height = int(stream["height"])
        except (KeyError, TypeError, ValueError) as error:
            raise ValueError("input video has invalid dimensions") from error
        if width < 1 or height < 1:
            raise ValueError("input video has invalid dimensions")
        return width, height, self._usable_rate(stream)

    def _usable_rate(self, stream: dict) -> Fraction:
        """Pick a sane constant rate; MediaRecorder WebM often reports avg 0/0 and r 1000/1."""
        for key in ("avg_frame_rate", "r_frame_rate"):
            try:
                rate = Fraction(stream.get(key) or "0/1")
            except (TypeError, ValueError, ZeroDivisionError):
                continue
            if self.MIN_FPS <= rate <= self.MAX_FPS:
                return rate
        return self.DEFAULT_FPS


class PersonMaskModel:
    """Own the local TFLite interpreter and turn each RGB frame into a mask."""

    def __init__(self, model_path: Path) -> None:
        if not model_path.is_file():
            raise FileNotFoundError(f"segmentation model not found: {model_path}")
        try:
            self.interpreter = Interpreter(model_path=str(model_path), num_threads=2)
            self.interpreter.allocate_tensors()
        except Exception as error:
            raise RuntimeError(f"could not load segmentation model: {error}") from error

        input_details = self.interpreter.get_input_details()
        output_details = self.interpreter.get_output_details()
        if len(input_details) != 1 or len(output_details) != 1:
            raise RuntimeError("segmentation model must expose one input and one output")
        self.input_detail = input_details[0]
        self.output_detail = output_details[0]
        self.input_shape = tuple(int(value) for value in self.input_detail["shape"])
        if len(self.input_shape) != 4 or self.input_shape[0] != 1 or self.input_shape[3] != 3:
            raise RuntimeError("segmentation model input must have shape [1, height, width, 3]")
        self.input_height = self.input_shape[1]
        self.input_width = self.input_shape[2]

    def predict(self, frame: np.ndarray) -> np.ndarray:
        resized = Image.fromarray(frame, mode="RGB").resize(
            (self.input_width, self.input_height), Image.Resampling.BILINEAR
        )
        sample = np.asarray(resized, dtype=np.float32)[None, ...] / 255.0
        input_type = self.input_detail["dtype"]
        if input_type == np.uint8:
            sample = np.rint(sample * 255.0).astype(np.uint8)
        elif input_type == np.int8:
            scale, zero_point = self.input_detail.get("quantization", (0.0, 0))
            if not scale:
                raise RuntimeError("segmentation model has unsupported int8 input quantization")
            sample = np.clip(np.rint(sample * 255.0 / scale + zero_point), -128, 127).astype(np.int8)
        elif input_type != np.float32:
            raise RuntimeError(f"unsupported segmentation input dtype: {input_type}")

        self.interpreter.set_tensor(self.input_detail["index"], sample)
        self.interpreter.invoke()
        values = self.interpreter.get_tensor(self.output_detail["index"]).astype(np.float32)
        if np.issubdtype(self.output_detail["dtype"], np.integer):
            scale, zero_point = self.output_detail.get("quantization", (0.0, 0))
            if scale:
                values = (values - zero_point) * scale

        values = np.squeeze(values, axis=0)
        if values.ndim == 3 and values.shape[2] > 1:
            if np.min(values) < 0.0 or np.max(values) > 1.0:
                shifted = values - np.max(values, axis=2, keepdims=True)
                exponentials = np.exp(shifted)
                values = exponentials / np.sum(exponentials, axis=2, keepdims=True)
            mask = 1.0 - values[:, :, 0]
        elif values.ndim == 3 and values.shape[2] == 1:
            mask = values[:, :, 0]
        elif values.ndim == 2:
            mask = values
        else:
            raise RuntimeError(f"unsupported segmentation output shape: {values.shape}")

        if np.min(mask) < 0.0 or np.max(mask) > 1.0:
            mask = 1.0 / (1.0 + np.exp(-np.clip(mask, -30.0, 30.0)))
        mask_image = Image.fromarray(np.uint8(np.clip(mask, 0.0, 1.0) * 255.0), mode="L")
        mask_image = mask_image.resize((frame.shape[1], frame.shape[0]), Image.Resampling.BILINEAR)
        return np.asarray(mask_image, dtype=np.float32) / 255.0


class FrameCompositor:
    """Blend the foreground mask with blur, black, a color, or an image."""

    def __init__(self, mode: str, background: str | None, blur: float) -> None:
        self.mode = mode
        self.blur = blur
        self.background_spec = background
        self.background_image: Image.Image | None = None
        self.background_color = (0, 255, 0) if mode == "replace" else (0, 0, 0)
        if background and background.startswith("#"):
            if not re.fullmatch(r"#[0-9a-fA-F]{6}", background):
                raise ValueError("background color must be #RRGGBB")
            self.background_color = tuple(int(background[index:index + 2], 16) for index in (1, 3, 5))
        elif background:
            try:
                with Image.open(background) as image:
                    self.background_image = image.convert("RGB").copy()
            except (OSError, ValueError) as error:
                raise ValueError(f"could not load background image: {error}") from error

    # Person probabilities below LOW are background and above HIGH are foreground; the
    # model leaves 5-25% residual probability on background, which otherwise bleeds through.
    MATTE_LOW = 0.35
    MATTE_HIGH = 0.65

    def refine(self, mask: np.ndarray) -> np.ndarray:
        """Turn soft class probabilities into a decisive matte with a smooth edge."""
        ramp = np.clip((mask - self.MATTE_LOW) / (self.MATTE_HIGH - self.MATTE_LOW), 0.0, 1.0)
        return ramp * ramp * (3.0 - 2.0 * ramp)

    def compose(self, frame: np.ndarray, mask: np.ndarray) -> np.ndarray:
        source = Image.fromarray(frame, mode="RGB")
        soft_mask = Image.fromarray(np.uint8(self.refine(mask) * 255.0), mode="L")
        soft_mask = soft_mask.filter(ImageFilter.GaussianBlur(radius=min(4.0, max(1.0, self.blur * 0.08))))

        if self.mode == "blur":
            background = source.filter(ImageFilter.GaussianBlur(radius=self.blur))
        elif self.background_image is not None:
            background = self.background_image.resize(source.size, Image.Resampling.LANCZOS)
        else:
            background = Image.new("RGB", source.size, self.background_color)
        return np.asarray(Image.composite(source, background, soft_mask), dtype=np.uint8)


class FFmpegFramePipe:
    """Stream raw frames through ffmpeg processes, retaining useful failures."""

    def __init__(self, ffmpeg: str) -> None:
        self.ffmpeg = ffmpeg
        self.decoder: subprocess.Popen[bytes] | None = None
        self.encoder: subprocess.Popen[bytes] | None = None
        self.decoder_errors: BinaryIO | None = None
        self.encoder_errors: BinaryIO | None = None

    def start_decoder(self, input_path: Path, frame_rate: Fraction) -> None:
        self.decoder_errors = tempfile.TemporaryFile()
        command = [
            self.ffmpeg,
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(input_path),
            "-map",
            "0:v:0",
            "-fps_mode",
            "cfr",
            "-r",
            f"{frame_rate.numerator}/{frame_rate.denominator}",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "pipe:1",
        ]
        self.decoder = subprocess.Popen(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=self.decoder_errors,
            bufsize=0,
        )

    def start_encoder(
        self,
        input_path: Path,
        output_path: Path,
        width: int,
        height: int,
        frame_rate: Fraction,
    ) -> None:
        self.encoder_errors = tempfile.TemporaryFile()
        command = [
            self.ffmpeg,
            "-y",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-pixel_format",
            "rgb24",
            "-video_size",
            f"{width}x{height}",
            "-framerate",
            f"{frame_rate.numerator}/{frame_rate.denominator}",
            "-i",
            "pipe:0",
            "-i",
            str(input_path),
            "-map",
            "0:v:0",
            "-map",
            "1:a?",
            "-map_metadata",
            "1",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "copy",
            "-movflags",
            "+faststart",
            str(output_path),
        ]
        self.encoder = subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=self.encoder_errors,
            bufsize=0,
        )

    def read_frame(self, frame_bytes: int) -> bytes | None:
        if self.decoder is None or self.decoder.stdout is None:
            raise RuntimeError("ffmpeg decoder was not started")
        result = bytearray()
        while len(result) < frame_bytes:
            ready, _, _ = select.select([self.decoder.stdout], [], [], 120)
            if not ready:
                raise TimeoutError("ffmpeg decoder stopped producing frames for 120 seconds")
            chunk = os.read(self.decoder.stdout.fileno(), frame_bytes - len(result))
            if not chunk:
                if not result:
                    return None
                raise RuntimeError("ffmpeg decoder ended in the middle of a video frame")
            result.extend(chunk)
        return bytes(result)

    def write_frame(self, frame: bytes) -> None:
        if self.encoder is None or self.encoder.stdin is None:
            raise RuntimeError("ffmpeg encoder was not started")
        if self.encoder.poll() is not None:
            raise RuntimeError(f"ffmpeg encoder exited early: {self._error_text(self.encoder_errors)}")
        offset = 0
        try:
            while offset < len(frame):
                if self.encoder.poll() is not None:
                    raise RuntimeError(f"ffmpeg encoder exited early: {self._error_text(self.encoder_errors)}")
                _, ready, _ = select.select([], [self.encoder.stdin], [], 120)
                if not ready:
                    raise TimeoutError("ffmpeg encoder stopped accepting frames for 120 seconds")
                written = os.write(self.encoder.stdin.fileno(), frame[offset:])
                if written <= 0:
                    raise RuntimeError("ffmpeg encoder accepted zero frame bytes")
                offset += written
        except (BrokenPipeError, OSError) as error:
            raise RuntimeError(f"ffmpeg encoder pipe closed early: {self._error_text(self.encoder_errors)}") from error

    def finish(self) -> None:
        if self.decoder is not None:
            self.decoder.stdout.close()
            return_code = self.decoder.wait(timeout=300)
            if return_code != 0:
                raise RuntimeError(f"ffmpeg decoder failed: {self._error_text(self.decoder_errors)}")
        if self.encoder is not None and self.encoder.stdin is not None:
            self.encoder.stdin.close()
            return_code = self.encoder.wait(timeout=300)
            if return_code != 0:
                raise RuntimeError(f"ffmpeg encoder failed: {self._error_text(self.encoder_errors)}")
        self.close_errors()

    def abort(self) -> None:
        for process in (self.decoder, self.encoder):
            if process is not None and process.poll() is None:
                process.kill()
                process.wait(timeout=5)
        self.close_errors()

    def close_errors(self) -> None:
        for file_handle in (self.decoder_errors, self.encoder_errors):
            if file_handle is not None and not file_handle.closed:
                file_handle.close()

    def _error_text(self, error_file: BinaryIO | None) -> str:
        if error_file is None:
            return "unknown ffmpeg error"
        error_file.seek(0)
        message = error_file.read().decode("utf-8", errors="replace").strip()
        return message or "no ffmpeg diagnostics"


class SegmentationEngine:
    """Coordinate probing, local inference, compositing, and audio-preserving encode."""

    def __init__(
        self,
        ffmpeg: str,
        ffprobe: str,
        model_path: Path,
        mode: str,
        background: str | None,
        blur: float,
    ) -> None:
        self.probe = MediaProbe(ffprobe)
        self.model = PersonMaskModel(model_path)
        self.compositor = FrameCompositor(mode, background, blur)
        self.pipe = FFmpegFramePipe(ffmpeg)
        self.mode = mode

    def run(self, input_path: Path, output_path: Path) -> dict[str, object]:
        if not input_path.is_file():
            raise FileNotFoundError(f"input video not found: {input_path}")
        if input_path.resolve() == output_path.resolve():
            raise ValueError("input and output paths must be different")
        if output_path.exists():
            raise FileExistsError(f"output already exists: {output_path}")
        width, height, frame_rate = self.probe.inspect(input_path)
        if width % 2 or height % 2:
            raise ValueError("H.264 yuv420p output requires even input width and height")
        output_path.parent.mkdir(parents=True, exist_ok=True)
        frame_bytes = width * height * 3
        frames = 0
        try:
            self.pipe.start_decoder(input_path, frame_rate)
            self.pipe.start_encoder(input_path, output_path, width, height, frame_rate)
            while True:
                raw_frame = self.pipe.read_frame(frame_bytes)
                if raw_frame is None:
                    break
                frame = np.frombuffer(raw_frame, dtype=np.uint8).reshape((height, width, 3))
                mask = self.model.predict(frame)
                processed = self.compositor.compose(frame, mask)
                self.pipe.write_frame(processed.tobytes())
                frames += 1
            if frames < 1:
                raise RuntimeError("ffmpeg produced no video frames")
            self.pipe.finish()
        except Exception:
            self.pipe.abort()
            raise
        return {
            "output": str(output_path),
            "frames": frames,
            "fps": float(frame_rate),
            "width": width,
            "height": height,
            "mode": self.mode,
        }


class SullaSegmentCLI:
    """Parse CLI options and emit one JSON result or error line."""

    def __init__(self) -> None:
        self.parser = SegmentArgumentParser(
            prog="sulla-segment",
            description="Segment a person locally and blur, remove, or replace the video background.",
        )
        self.parser.add_argument("--input", required=True, type=Path, help="source video")
        self.parser.add_argument("--output", required=True, type=Path, help="new output video path")
        self.parser.add_argument(
            "--mode",
            required=True,
            choices=("blur", "remove", "replace"),
            help="blur background, remove it onto black, or replace it (green by default)",
        )
        self.parser.add_argument(
            "--background",
            help="replacement image path or #RRGGBB color; used by replace mode",
        )
        self.parser.add_argument("--blur", type=float, default=25.0, help="background blur radius (default: 25)")
        self.parser.add_argument(
            "--model",
            type=Path,
            default=Path("/opt/sulla-media/models/selfie_multiclass_256x256.tflite"),
            help="TFLite segmentation model (defaults to the bundled MediaPipe model)",
        )

    def run(self, arguments: list[str] | None = None) -> int:
        try:
            options = self.parser.parse_args(arguments)
            if options.blur <= 0:
                raise ValueError("--blur must be greater than zero")
            engine = SegmentationEngine(
                ffmpeg=os.environ.get("SULLA_FFMPEG", "/opt/sulla-media/bin/ffmpeg"),
                ffprobe=os.environ.get("SULLA_FFPROBE", "/opt/sulla-media/bin/ffprobe"),
                model_path=options.model,
                mode=options.mode,
                background=options.background,
                blur=options.blur,
            )
            result = engine.run(options.input, options.output)
            print(json.dumps(result, separators=(",", ":")))
            return 0
        except Exception as error:
            print(json.dumps({"error": str(error)}, separators=(",", ":")), file=sys.stderr)
            return 1


if __name__ == "__main__":
    raise SystemExit(SullaSegmentCLI().run())
