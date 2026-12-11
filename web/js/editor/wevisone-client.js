/**
 * WeVisOne-VL（tencent/WeVisOne-VL-4B）を ComfyUI の /prompt 経由で呼ぶクライアント。DOM 非依存。
 * Comic Creator の static/js/wevisone-client.js を Mask Editor One 用に移植したもの。
 *
 * 前提: ComfyUI に paralaif/ComfyUI-WeVisOne-VL（WeVisOneVLLoader / WeVisOneVLPerceive）が入っていて、
 * 重み（wevisone_vl_*.safetensors）が text_encoders にあること。
 *
 * テキスト出力は `<ref>ラベル</ref><box><x1><y1><x2><y2>,...</box>`（0-1000 正規化、x が先）。
 */

const LOADER = "WeVisOneVLLoader";
const PERCEIVE = "WeVisOneVLPerceive";
const SUBFOLDER = "mask_editor_wevisone";
const POLL_MS = 400;
const TIMEOUT_MS = 10 * 60 * 1000;

/** 使えるか・重みの候補。{ available, models: string[] }。ノードが無ければ available=false */
export async function wevisoneStatus() {
    try {
        const res = await fetch(`/object_info/${LOADER}`);
        if (!res.ok) return { available: false, models: [] };
        const info = (await res.json())[LOADER];
        if (!info) return { available: false, models: [] };
        const spec = info.input?.required?.clip_name;
        // 新形式 ["COMBO", {options}] と旧形式 [[...]] の両方
        const opts = Array.isArray(spec?.[0]) ? spec[0] : (spec?.[1]?.options || []);
        const models = opts.filter(n => /wevis/i.test(n));
        return { available: models.length > 0, models };
    } catch (_) {
        return { available: false, models: [] };
    }
}

/** 4B・int8 を優先して既定の重みを選ぶ */
export function pickWevisoneModel(models) {
    return models.find(n => /4b/i.test(n) && /int8/i.test(n)) || models.find(n => /4b/i.test(n)) || models[0] || "";
}

/** Blob（画像）を ComfyUI の input/mask_editor_wevisone/ へ上げ、LoadImage に渡す名前を返す */
async function uploadImage(blob, name) {
    const form = new FormData();
    form.append("image", new File([blob], name, { type: blob.type || "image/png" }));
    form.append("subfolder", SUBFOLDER);
    form.append("overwrite", "true");
    const res = await fetch("/upload/image", { method: "POST", body: form });
    if (!res.ok) throw new Error(`upload HTTP ${res.status}`);
    const d = await res.json();
    return d.subfolder ? `${d.subfolder}/${d.name}` : d.name;
}

async function waitHistory(promptId) {
    const t0 = Date.now();
    for (;;) {
        const res = await fetch(`/history/${promptId}`);
        if (res.ok) {
            const h = (await res.json())[promptId];
            if (h?.status?.completed !== undefined && (h.status.completed || h.status.status_str === "error")) return h;
        }
        if (Date.now() - t0 > TIMEOUT_MS) throw new Error("WeVisOne: timeout");
        await new Promise(r => setTimeout(r, POLL_MS));
    }
}

function historyError(h) {
    const m = (h.status?.messages || []).find(x => x[0] === "execution_error");
    return m ? `${m[1]?.node_type || ""}: ${m[1]?.exception_message || "error"}`.trim() : "execution failed";
}

const SHAPE_RE = /<ref>([\s\S]*?)<\/ref>\s*<box>([\s\S]*?)(?:<\/box>|(?=<ref>)|$)/g;

/** 出力 → [{ label, x1, y1, x2, y2 }]（0〜1）。<OBJ> などの付加トークンは無視 */
export function parseWevisone(raw) {
    const out = [];
    for (const m of String(raw || "").matchAll(SHAPE_RE)) {
        const label = m[1].trim();
        for (const seg of m[2].split(",")) {
            const v = [...seg.matchAll(/<(\d{1,4})>/g)].map(x => +x[1] / 1000);
            if (v.length < 4) continue;
            const [x1, y1, x2, y2] = v;
            if (x2 > x1 && y2 > y1) out.push({ label, x1, y1, x2, y2 });
        }
    }
    return out;
}

/**
 * テキスト指定のアルファマット（matting タスク）。インスタンスごとのマスクを返す。
 * image: Blob, fileName: input/ に置く名前（同じノードは上書き）
 * 戻り値: [{ mask_b64: "/view?...", score: null, label }]
 */
export async function runWevisoneMatting({ image, fileName, model, query, maxLength = 2048 }) {
    const name = await uploadImage(image, fileName);
    const g = {
        img: { class_type: "LoadImage", inputs: { image: name } },
        ld:  { class_type: LOADER, inputs: { clip_name: model } },
        p:   { class_type: PERCEIVE, inputs: { clip: ["ld", 0], image: ["img", 0], task: "matting", query, max_length: maxLength, individual_masks: true } },
        t:   { class_type: "PreviewAny", inputs: { source: ["p", 0] } },
        m:   { class_type: "MaskToImage", inputs: { mask: ["p", 3] } },
        v:   { class_type: "PreviewImage", inputs: { images: ["m", 0] } },
    };
    const res = await fetch("/prompt", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: g }) });
    if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(`WeVisOne: HTTP ${res.status} ${e?.error?.message || ""} ${Object.values(e?.node_errors || {}).map(n => n.errors?.[0]?.details).join(" ")}`.trim());
    }
    const { prompt_id: pid } = await res.json();
    const h = await waitHistory(pid);
    if (h.status?.status_str === "error") {
        const msg = historyError(h);
        // 何も見つからないとマスクが0枚になり、MaskToImage / PreviewImage が空のバッチで失敗する → 該当なし
        if (/with size 0/.test(msg)) return [];
        throw new Error(`WeVisOne: ${msg}`);
    }
    const out = h.outputs || {};
    const tx = out.t?.text;
    const labels = parseWevisone(Array.isArray(tx) ? tx.join("\n") : (tx || "")).map(b => b.label);
    return (out.v?.images || []).map((im, i) => ({
        mask_b64: `/view?filename=${encodeURIComponent(im.filename)}&subfolder=${encodeURIComponent(im.subfolder || "")}&type=${im.type || "temp"}`,
        score: null,
        label: `#${i + 1} ${labels[i] || ""}`.trim().slice(0, 24),
    }));
}
