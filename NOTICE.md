Sulla Desktop
Copyright (c) 2025-2026 Praxeic Inc

This product is a derivative work of Rancher Desktop, originally developed
by SUSE LLC / Rancher Labs, Inc. and contributors
(https://github.com/rancher-sandbox/rancher-desktop).

Original Rancher Desktop source code is Copyright (c) 2021-2025 SUSE LLC
and is licensed under the Apache License, Version 2.0 (LICENSES/Apache-2.0.txt).

All modifications and new code are Copyright (c) 2025-2026 Praxeic Inc
and are licensed under the GNU General Public License v2.0 or later (LICENSE).

Files carry a header that says which license applies. Files with only a
SUSE LLC notice are unmodified Rancher Desktop code under the Apache License 2.0.

Runtime voice-model notice
--------------------------

WeSpeaker ResNet34 VoxCeleb speaker-embedding weights are downloaded at runtime from
https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_resnet34.onnx
and distributed under the VoxCeleb dataset terms. WeSpeaker's pretrained model
documentation states VoxCeleb weights follow the Creative Commons Attribution 4.0
International License (CC BY 4.0): https://github.com/wenet-e2e/wespeaker/blob/master/docs/pretrained.md
The model weights require attribution; dataset provenance has not been independently
cleared by this project.

Spreadsheet editor dependencies
-------------------------------

The Files spreadsheet editor uses `@univerjs/presets` and
`@univerjs/preset-sheets-core` version 1.7.0, Copyright DreamNum Co., Ltd.,
under the Apache License 2.0 (`LICENSES/Apache-2.0.txt`). Its React runtime
uses `react` and `react-dom` version 19.3.1, Copyright Meta Platforms, Inc. and
affiliates, under the MIT License (`LICENSES/MIT.txt`). `rxjs` version 7.8.2
is also used under the Apache License 2.0. These direct dependencies are pinned
in `package.json` and `yarn.lock`.
