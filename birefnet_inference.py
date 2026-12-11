"""
BiRefNet / BiRefNet-v2 background removal — ComfyUI ネイティブ実装を使用。
モデル種別（v1 / v2 / v2 lite）は ComfyUI 側の loader が state_dict のキーで判別する。
comfy.bg_removal_model / comfy.background_removal.birefnet を利用するため
transformers や HuggingFace Hub へのアクセスは不要。
"""
import io
import base64
import logging
import pathlib

import numpy as np
from PIL import Image

log = logging.getLogger(__name__)

_bg_model = None
_loaded_path = None
_loaded_name = None

# 既定モデルの優先順（モデル名の指定が無いときに使う）。
# 旧版との互換のため BiRefNet(v1) を先に置き、v1 が無ければ BiRefNet-v2 の汎用モデルを使う。
_DEFAULT_ORDER = (
    "birefnet.safetensors",
    "BiRefNet.safetensors",
    "BiRefNet-general.safetensors",
    "birefnet-general.safetensors",
    "birefnet_v2_dis5k_bf16.safetensors",
    "birefnet_v2_lite_dis5k_bf16.safetensors",
)


class BiRefNetError(Exception):
    """ユーザーにそのまま見せてよいエラー（パスを含まない）。"""


# ---------------------------------------------------------------------------
# Model discovery
# ---------------------------------------------------------------------------

def _model_dirs() -> list[pathlib.Path]:
    """background_removal のモデルフォルダ。extra_model_paths.yaml で足したフォルダも含める。"""
    try:
        import folder_paths
        dirs = [pathlib.Path(p) for p in folder_paths.get_folder_paths("background_removal")]
        if dirs:
            return dirs
        return [pathlib.Path(folder_paths.models_dir) / "background_removal"]
    except Exception:
        # folder_paths に background_removal が登録されていない古い ComfyUI など
        try:
            import folder_paths
            return [pathlib.Path(folder_paths.models_dir) / "background_removal"]
        except Exception:
            return [pathlib.Path(__file__).resolve().parents[2] / "models" / "background_removal"]


def _scan_models() -> dict[str, pathlib.Path]:
    """{表示名(フォルダからの相対パス, / 区切り): 実パス}。同名は先に見つかったフォルダを優先。"""
    found: dict[str, pathlib.Path] = {}
    for d in _model_dirs():
        if not d.is_dir():
            continue
        for p in sorted(d.rglob("*.safetensors"), key=lambda x: str(x).lower()):
            if not p.is_file():
                continue
            name = p.relative_to(d).as_posix()
            found.setdefault(name, p)
    return found


def _model_kind(name: str) -> str:
    n = name.lower()
    if "v2" in n:
        return "v2"
    if "birefnet" in n:
        return "v1"
    return "other"


def _default_resolution(name: str | None) -> int:
    """HRSOD / HR 系は高解像度で学習されているので 2048、それ以外は 1024。"""
    n = (name or "").lower()
    if "hrsod" in n or "_hr" in n or "-hr" in n:
        return 2048
    return 1024


def list_models() -> list[dict]:
    try:
        return [
            {"name": n, "kind": _model_kind(n), "resolution": _default_resolution(n)}
            for n in sorted(_scan_models(), key=str.lower)
        ]
    except Exception as e:
        log.warning("BiRefNet list_models() failed: %s", e)
        return []


def _resolve_model(model_name: str | None) -> tuple[str, pathlib.Path] | None:
    """モデル名 → (名前, 実パス)。名前はスキャン結果の一覧にあるものだけ受け付ける（パストラバーサル対策）。"""
    models = _scan_models()
    if model_name:
        p = models.get(model_name)
        if p is None:
            log.warning("BiRefNet: requested model not found: %r", model_name)
            return None
        return model_name, p
    for name in _DEFAULT_ORDER:
        if name in models:
            return name, models[name]
    for name in sorted(models, key=str.lower):
        return name, models[name]
    return None


def _find_model_path() -> pathlib.Path | None:
    r = _resolve_model(None)
    return r[1] if r else None


# ---------------------------------------------------------------------------
# Status / public API
# ---------------------------------------------------------------------------

def _v2_supported() -> bool:
    try:
        import comfy.background_removal.birefnet_v2  # noqa: F401
        return True
    except Exception:
        return False


def get_status() -> dict:
    default = _resolve_model(None)
    return {
        "loaded":       _bg_model is not None,
        "model_found":  default is not None,
        "model_path":   default[0] if default else None,
        "loaded_model": _loaded_name,
        "models":       list_models(),
        "v2_supported": _v2_supported(),
    }


def unload_model() -> None:
    """読み込み済みモデルを手放す。ComfyUI の LoadedModel は weakref なので参照を切れば解放される。"""
    global _bg_model, _loaded_path, _loaded_name
    if _bg_model is None:
        return
    _bg_model = None
    _loaded_path = None
    _loaded_name = None
    import gc
    gc.collect()
    try:
        import comfy.model_management as mm
        mm.cleanup_models()
        mm.soft_empty_cache()
    except Exception:
        pass


def load_model(model_name: str | None = None) -> None:
    global _bg_model, _loaded_path, _loaded_name

    resolved = _resolve_model(model_name)
    if resolved is None:
        if model_name:
            raise BiRefNetError(f"BiRefNet model not found: {model_name}")
        raise BiRefNetError(
            "BiRefNet model not found in models/background_removal/ "
            "(or a background_removal folder in extra_model_paths.yaml). "
            "Download birefnet.safetensors (Comfy-Org/BiRefNet) or "
            "birefnet_v2_*.safetensors (Comfy-Org/BiRefNet-v2) from HuggingFace "
            "and place it in ComfyUI/models/background_removal/"
        )
    name, path = resolved
    if _bg_model is not None and _loaded_path == str(path):
        return

    # 別のモデルに切り替えるときは先に解放して VRAM の二重確保を避ける
    unload_model()

    log.info("BiRefNet: loading %s", name)
    from comfy.bg_removal_model import load as _comfy_load
    model = _comfy_load(str(path))
    if model is None:
        if _model_kind(name) == "v2" and not _v2_supported():
            raise BiRefNetError(
                f"{name} is a BiRefNet-v2 model. Update ComfyUI to a version that supports BiRefNet-v2."
            )
        raise BiRefNetError(
            f"{name} is not a BiRefNet / BiRefNet-v2 model that ComfyUI can load."
        )

    _bg_model = model
    _loaded_path = str(path)
    _loaded_name = name
    log.info("BiRefNet loaded OK: %s", name)


def run_inference(image_pil: Image.Image, model_name: str | None = None, resolution: int | None = None) -> str:
    """
    BiRefNet / BiRefNet-v2 で背景除去を実行する。

    model_name: models/background_removal/ 内のファイル名（None = 既定）
    resolution: 推論時の正方形サイズ（32 の倍数、256〜4096。None = モデルに合わせて自動）

    戻り値: 前景マスクの data-URL PNG 文字列
        白 (255) = 前景（被写体）
        黒 (0)   = 背景
    """
    load_model(model_name)

    if resolution is None:
        resolution = _default_resolution(_loaded_name)
    resolution = int(resolution)
    if resolution % 32 != 0 or not 256 <= resolution <= 4096:
        raise BiRefNetError("resolution must be a multiple of 32 between 256 and 4096")

    import torch

    # PIL → ComfyUI テンソル形式 (1, H, W, 3) float32 [0, 1]
    rgb = np.array(image_pil.convert("RGB")).astype(np.float32) / 255.0
    image_tensor = torch.from_numpy(rgb).unsqueeze(0)  # (1, H, W, 3)

    # comfy.bg_removal_model.encode_image が前処理・推論・後処理を一括で行う。
    # 戻り値: (B, H, W) float32 マスク [0, 1]  ← squeeze(1) 済みで (B,1,H,W) ではない
    try:
        mask_tensor = _bg_model.encode_image(image_tensor, image_size=resolution)
    except TypeError:
        # image_size 引数が無い古い ComfyUI
        mask_tensor = _bg_model.encode_image(image_tensor)

    mask_np = mask_tensor[0].cpu().float().detach().numpy()
    mask_u8 = (mask_np * 255).clip(0, 255).astype(np.uint8)

    buf = io.BytesIO()
    Image.fromarray(mask_u8, "L").save(buf, format="PNG")
    b64 = base64.b64encode(buf.getvalue()).decode()
    return f"data:image/png;base64,{b64}"
