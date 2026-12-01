// SPDX-License-Identifier: GPL-2.0-or-later

export interface GraphPoint { x: number; y: number }
export interface GraphSize { width: number; height: number }

export class TeamsGraphViewport {
  readonly x: number;
  readonly y: number;
  readonly scale: number;

  constructor(x = 0, y = 0, scale = 1) {
    this.x = x;
    this.y = y;
    this.scale = scale;
  }

  pan(dx: number, dy: number) {
    return new TeamsGraphViewport(this.x + dx, this.y + dy, this.scale);
  }

  zoomAt(factor: number, anchor: GraphPoint) {
    const scale = Math.min(2, Math.max(Math.min(this.scale, 0.15), this.scale * factor));
    const ratio = scale / this.scale;

    return new TeamsGraphViewport(anchor.x - (anchor.x - this.x) * ratio, anchor.y - (anchor.y - this.y) * ratio, scale);
  }

  center(point: GraphPoint, stage: GraphSize, scale = this.scale) {
    return new TeamsGraphViewport(stage.width / 2 - point.x * scale, stage.height / 2 - point.y * scale, scale);
  }

  fit(bounds: GraphSize, stage: GraphSize, initialPoint?: GraphPoint) {
    if (bounds.width <= 0 || bounds.height <= 0 || stage.width <= 0 || stage.height <= 0) return this;
    // Reserve space for the floating controls and legend when fitting.
    const padding = Math.min(54, stage.width / 4, stage.height / 4);
    const scale = Math.min(1, (stage.width - 2 * padding) / bounds.width, (stage.height - 2 * padding) / bounds.height);
    if (initialPoint && scale < 0.55) {
      return new TeamsGraphViewport(stage.width / 2 - initialPoint.x * 0.75, 62 - initialPoint.y * 0.75, 0.75);
    }

    return this.center({ x: bounds.width / 2, y: bounds.height / 2 }, stage, scale);
  }
}
