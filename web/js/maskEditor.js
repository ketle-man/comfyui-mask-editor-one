// v0.1.14
import { app } from "../../../scripts/app.js";
import { MaskEditorModal } from "./editor/MaskEditorModal.js";
import { t } from "./editor/i18n.js";
import { LayerManager } from "./editor/LayerManager.js";
import { CanvasCompositor } from "./editor/CanvasCompositor.js";
import { registerMaskPreviewCallback, unregisterMaskPreviewCallback, notifyMaskPreviewUpdate, persistBgImage } from "./editor/nodeState.js";

const _modalCache = new Map();

// ノードごとの BG 画像 file input（共有）
let _bgFileInput = null;
function _getBgFileInput() {
    if (!_bgFileInput) {
        _bgFileInput = document.createElement("input");
        _bgFileInput.type = "file";
        _bgFileInput.accept = "image/*";
        _bgFileInput.style.display = "none";
        document.body.appendChild(_bgFileInput);
    }
    return _bgFileInput;
}

function openMaskEditor(node) {
    let modal = _modalCache.get(node.id);
    if (!modal) {
        modal = new MaskEditorModal(node);
        _modalCache.set(node.id, modal);
    }
    modal.open();
}

function hideLayerDataWidget(node) {
    const w = node.widgets?.find(w => w.name === "layer_data");
    if (!w) return;
    if (w.element) {
        w.element.style.display = "none";
        w.element.style.height  = "0";
        w.element.style.overflow = "hidden";
    }
    // Nodes 2.0（Vue ノード）・新しいフロントエンドは hidden を見る（canvas でも非表示になる）
    try { w.hidden = true; } catch {}
    // 旧フロントエンド（canvas 描画）向け
    w.draw = () => {};
    w.computeSize = () => [0, -4];
}

// BG 画像をサーバーキャッシュに送信
function _storeBgImage(nodeId, dataUrl, filename = "") {
    fetch("/mask_editor/store_image", {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({
            node_id:      String(nodeId),
            bg_image_b64: dataUrl,
            filename:     filename,
        }),
    }).catch(() => {});
}

// Image オブジェクトを非同期ロード
function _loadImage(src) {
    return new Promise(resolve => {
        const img = new Image();
        img.onload  = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = src;
    });
}

// ノードプレビューの高さ
const PREVIEW_H = 160;

app.registerExtension({
    name: "ComfyUI.MaskEditorOne",

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "MaskEditorOne") return;

        const origOnNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = origOnNodeCreated ? origOnNodeCreated.apply(this, arguments) : undefined;
            const node = this;

            hideLayerDataWidget(node);

            // ─── マスクプレビューコールバック登録 ──────────
            // node オブジェクトをキーにする（onNodeCreated 時点では id=-1 のため id は使わない）
            registerMaskPreviewCallback(node, (maskDataUrl) => {
                node._maskDataUrl = maskDataUrl;
                _loadImage(maskDataUrl).then(img => {
                    node._maskImg = img;
                    node._previewMode = "mask";
                });
            });

            // ─── 状態 ──────────────────────────────────────
            // _bgImg / _maskImg / _previewMode は代入されるとプレビューを更新する
            // （Workflow Studio 等の外部連携もこれらを直接代入するため、アクセサで拾う）
            node._bgDataUrl     = null;   // BG 選択画像の data URL
            node._maskDataUrl   = null;   // Apply 後のマスクプレビュー data URL
            _defineReactive(node, "_bgImg",       null);    // BG Image オブジェクト
            _defineReactive(node, "_maskImg",     null);    // マスク Image オブジェクト
            _defineReactive(node, "_previewMode", "image"); // "image" | "mask"

            // ─── BG ボタン ─────────────────────────────────
            const bgWidget = node.addWidget("button", t("node.loadImage"), null, () => {
                const input = _getBgFileInput();
                input.onchange = null;
                input.onchange = async (e) => {
                    const file = e.target.files[0];
                    if (!file) return;
                    await _loadFileAsBg(node, file);
                    input.value = "";
                };
                input.click();
            });
            node._bgWidget = bgWidget;

            // ─── IMG / MASK 切り替えボタン ─────────────────
            // ボタン名は「次にクリックすると切り替わる先」を示す
            const viewWidget = node.addWidget("button", t("node.showMask"), null, () => {
                node._previewMode = node._previewMode === "image" ? "mask" : "image";
            });
            node._viewWidget = viewWidget;

            // ─── Edit Mask ボタン ──────────────────────────
            // 外部連携（Workflow Studio 等）が node._bgDataUrl を直接差し替えた後に呼び、
            // properties.bg_image を同期する（呼ばないと再読み込み時に古い画像が復元される）
            node._persistBgDataUrl = async (dataUrl, filename = "external_image.png") => {
                const blob = await (await fetch(dataUrl)).blob();
                return persistBgImage(node, blob, filename);
            };
            node._editMaskWidget = node.addWidget("button", t("node.editMask"), null, () => openMaskEditor(node));

            // ─── プレビュー（常時表示・ドロップゾーン兼用） ───
            // canvas への直接描画（onDrawForeground）は Nodes 2.0（Vue ノード）では表示されないため、
            // クラシック表示・Nodes 2.0 の両方で出る DOM ウィジェットにする。
            _addPreviewWidget(node);
            _refreshPreview(node);

            _resizeNode(node);
            return r;
        };

        // ComfyUI の自動プレビュー（onDrawBackground → updatePreviews → node.imgs）を抑制
        // onDrawBackground は毎フレーム呼ばれ nodeOutputStore から node.imgs を設定するため
        // onExecuted での null クリアでは効果がなく、ここで完全にスキップする必要がある
        nodeType.prototype.onDrawBackground = function () {
            // no-op: 独自プレビューは DOM ウィジェットで表示するため自動プレビューは不要
        };

        // ワークフロー読み込み後も layer_data を非表示に保つ
        const origOnConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function (info) {
            if (origOnConfigure) origOnConfigure.apply(this, arguments);
            hideLayerDataWidget(this);
            _resizeNode(this);
            // 背景画像の復元を待ってからマスクプレビューを作る（layer_data に width/height が無い場合のサイズ決定に必要）
            const self = this;
            (async () => {
                if (self.properties?.bg_image) await _restoreBgImage(self, self.properties.bg_image);
                await _restoreMaskPreview(self);
            })();
        };

        // ノード削除時にモーダルキャッシュ・コールバックをクリア
        const origOnRemoved = nodeType.prototype.onRemoved;
        nodeType.prototype.onRemoved = function () {
            _modalCache.delete(this.id);
            unregisterMaskPreviewCallback(this);
            if (origOnRemoved) origOnRemoved.apply(this, arguments);
        };
    },
});

// プレビューは DOM ウィジェット（高さは computeSize に含まれる）
function _resizeNode(node) {
    const base = node.computeSize();

    const currentWidth = node.size?.[0] ?? base[0];
    const currentHeight = node.size?.[1] ?? base[1];

    // Preserve any manual resizing. Only grow the node if it is too
    // small to fit the widgets and preview area.
    node.size[0] = Math.max(currentWidth, base[0]);
    node.size[1] = Math.max(currentHeight, base[1]);
}

// 代入されたらプレビューを更新するプロパティを定義する
function _defineReactive(node, key, initial) {
    let value = initial;
    Object.defineProperty(node, key, {
        configurable: true,
        enumerable:   true,
        get() { return value; },
        set(v) {
            if (v === value) return;
            value = v;
            _refreshPreview(node);
        },
    });
}

// プレビュー用の DOM ウィジェット
function _addPreviewWidget(node) {
    const root = document.createElement("div");
    root.className = "me-node-preview";
    root.style.cssText =
        // 高さはフロントエンドに任せる（クラシックはノードの高さ、Nodes 2.0 は高さ変更ハンドルで伸びる）
        `position:relative;width:100%;height:100%;min-height:${PREVIEW_H}px;` +
        "background:#111;border-radius:4px;overflow:hidden;box-sizing:border-box;";

    const img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    // 絶対配置にして画像の固有サイズがレイアウト（Nodes 2.0 の flex）に影響しないようにする
    img.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:contain;display:none;pointer-events:none;";

    const badge = document.createElement("div");
    badge.style.cssText =
        "position:absolute;left:0;top:0;padding:2px 6px;font:10px sans-serif;color:#ccc;" +
        "background:rgba(0,0,0,0.55);pointer-events:none;display:none;";

    const empty = document.createElement("div");
    empty.textContent = t("node.dropImage");
    empty.style.cssText =
        "position:absolute;inset:1px;display:flex;align-items:center;justify-content:center;" +
        "border:1px dashed #444;border-radius:4px;color:#666;font:12px sans-serif;pointer-events:none;";

    root.append(img, badge, empty);

    // ─── ファイルドロップ ───
    const hasImageFile = (e) =>
        [...(e.dataTransfer?.items ?? [])].some(it => it.kind === "file" && it.type.startsWith("image/"));
    const setHover = (on) => { root.style.outline = on ? "2px solid #4a90d9" : ""; };
    root.addEventListener("dragover", (e) => {
        if (!hasImageFile(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "copy";
        setHover(true);
    });
    root.addEventListener("dragleave", () => setHover(false));
    root.addEventListener("drop", (e) => {
        setHover(false);
        const file = [...(e.dataTransfer?.files ?? [])].find(f => f.type.startsWith("image/"));
        if (!file) return;
        // ComfyUI 本体のドロップ処理（ワークフロー読み込み・LoadImage ノード追加）に渡さない
        e.preventDefault();
        e.stopPropagation();
        _loadFileAsBg(node, file);
    });

    node._previewEls = { root, img, badge, empty };
    const widget = node.addDOMWidget("mask_preview", "mask_preview", root, {
        serialize:    false,
        hideOnZoom:   false,
        getValue:     () => undefined,
        setValue:     () => {},
        getMinHeight: () => PREVIEW_H,
    });
    widget.serialize = false;
    return widget;
}

// プレビュー表示と切り替えボタンの表記を現在の状態に合わせる
function _refreshPreview(node) {
    const els = node._previewEls;
    const mode = node._previewMode;
    if (els) {
        const src = (mode === "mask" ? node._maskImg : node._bgImg)?.src;
        if (src) {
            if (els.img.getAttribute("src") !== src) els.img.src = src;
            els.img.style.display   = "";
            els.badge.style.display = "";
            els.badge.textContent   = mode === "mask" ? "MASK" : "IMAGE";
            els.empty.style.display = "none";
        } else {
            els.img.removeAttribute("src");
            els.img.style.display   = "none";
            els.badge.style.display = "none";
            els.empty.style.display = "";
        }
    }
    // ボタン名は「次にクリックすると切り替わる先」を示す
    const vw = node._viewWidget;
    if (vw) {
        const label = mode === "image" ? t("node.showMask") : t("node.showImage");
        vw.name  = label;
        vw.label = label;
    }
    node.setDirtyCanvas?.(true, true);
}

// ファイルを BG 画像として読み込む（ボタン・ドロップ共用）
async function _loadFileAsBg(node, file) {
    return new Promise(resolve => {
        const reader = new FileReader();
        reader.onload = async (ev) => {
            const dataUrl = ev.target.result;
            node._bgDataUrl   = dataUrl;
            node._bgImg       = await _loadImage(dataUrl);
            node._previewMode = "image";
            _storeBgImage(node.id, dataUrl, file.name);
            persistBgImage(node, file);
            const lw = node.widgets?.find(w => w.name === "layer_data");
            if (lw) lw.value = "{}";
            _resizeNode(node);
            node.setDirtyCanvas(true, true);
            _modalCache.get(node)?.reloadBackground(dataUrl);
            resolve();
        };
        reader.readAsDataURL(file);
    });
}

// ワークフローに保存された参照から BG 画像を復元（input フォルダから読み込み）
async function _restoreBgImage(node, bg) {
    const params = new URLSearchParams({ filename: bg.name, subfolder: bg.subfolder, type: "input" });
    const res = await fetch("/view?" + params).catch(() => null);
    if (!res?.ok) return;
    const blob = await res.blob();
    const dataUrl = await new Promise(resolve => {
        const reader = new FileReader();
        reader.onload = ev => resolve(ev.target.result);
        reader.readAsDataURL(blob);
    });
    // 復元中に別の画像（外部連携・ユーザー操作）がセットされていたら上書きしない
    if (node._bgDataUrl) return;
    node._bgDataUrl = dataUrl;
    node._bgImg     = await _loadImage(dataUrl);
    _storeBgImage(node.id, dataUrl, bg.filename);
    node.setDirtyCanvas(true, true);
}

// ワークフローに保存された layer_data からマスクプレビューを再生成
async function _restoreMaskPreview(node) {
    const value = node.widgets?.find(w => w.name === "layer_data")?.value;
    let json;
    try { json = JSON.parse(value); } catch { return; }
    if (!json?.layers?.length) return;
    // 外部連携が書いた layer_data は width/height を持たないため、背景画像のサイズを使う
    const w = json.width  ?? node._bgImg?.naturalWidth;
    const h = json.height ?? node._bgImg?.naturalHeight;
    if (!w || !h) return;
    const layerMgr = new LayerManager(w, h);
    await layerMgr.fromJSON(json);
    const inverted = !!node.widgets?.find(w => w.name === "invert_mask")?.value;
    const gray = new CanvasCompositor().compositeGray(layerMgr.layers, layerMgr.width, layerMgr.height, inverted);
    notifyMaskPreviewUpdate(node, gray.toDataURL("image/png"));
}

