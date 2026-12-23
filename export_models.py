"""Převede stažené váhy (weights/) na modely pro prohlížeč (web/models/).

Použití: python export_models.py [název ...]
"""
import hashlib, json, pathlib, sys
import numpy as np
import torch
from PIL import Image
from skimage import data

# torch >= 2.16 už nemá torch.jit.script, knihovna spandrel_extra_arches ho při importu volá.
if not hasattr(torch.jit, "script"):
    torch.jit.script = lambda f=None, *a, **k: f
import onnx
import onnxruntime as ort
import spandrel
import spandrel_extra_arches
from onnx import TensorProto, helper, numpy_helper

spandrel_extra_arches.install()
ROOT = pathlib.Path(__file__).parent
OUT = ROOT / "web/models"
PART = 40_000_000  # GitHub nepřijme soubor nad 100 MB, větší modely se proto dělí

MODELS = {
    "rychly": dict(src="4xNomosUni_span_multijpg.safetensors", kind="upscale", label="Rychlá", input=256, scale=4,
                   phoneDefault=False, hint="Nejrychlejší, s jemnějším detailem. Hodí se na velké sady."),
    "kvalitni": dict(src="4xNomos2_realplksr_dysample.safetensors", kind="upscale", label="Vysoká", input=192, scale=4,
                     pcDefault=True, phoneDefault=True, hint="Přirozený detail v obličejích, vlasech i textuře."),
    "barvy-male": dict(src="ddcolor_paper_tiny.pth", kind="color", label="Úsporné", input=512, scale=1, phoneDefault=True),
    "barvy-velke": dict(src="ddcolor_modelscope.pth", kind="color", label="Věrnější", input=512, scale=1, bits=8, pcDefault=True),
}


def shrink_weights(model, bits):
    """Zmenší stahovaný soubor: váhy uloží v 16 nebo 8 bitech (s měřítkem pro každý kanál).

    Po načtení se převedou zpět na 32 bitů, takže není nutná podpora f16 v grafice.
    """
    restore = []
    for t in list(model.graph.initializer):
        if t.data_type != TensorProto.FLOAT or np.prod(t.dims) <= 256:
            continue
        a, name = numpy_helper.to_array(t), t.name
        if bits == 8 and a.ndim >= 2 and a.size > 10_000:
            scale = np.abs(a).max(axis=tuple(range(1, a.ndim)), keepdims=True) / 127
            scale[scale == 0] = 1
            t.CopyFrom(numpy_helper.from_array(np.round(a / scale).astype(np.int8), name + "_i8"))
            model.graph.initializer.append(numpy_helper.from_array(scale.astype(np.float32), name + "_scale"))
            restore += [helper.make_node("Cast", [name + "_i8"], [name + "_f"], to=TensorProto.FLOAT),
                        helper.make_node("Mul", [name + "_f", name + "_scale"], [name])]
        elif np.abs(a).max() < 60000:
            t.CopyFrom(numpy_helper.from_array(a.astype(np.float16), name + "_f16"))
            restore.append(helper.make_node("Cast", [name + "_f16"], [name], to=TensorProto.FLOAT))
    nodes = restore + list(model.graph.node)
    del model.graph.node[:]
    model.graph.node.extend(nodes)
    return model


def simplify(net):
    """Nahradí tréninkové konstrukce jejich hotovým výsledkem, aby se daly převést."""
    for mod in net.modules():
        for key, child in list(mod.named_children()):
            if hasattr(child, "eval_conv") and hasattr(child, "update_params"):  # SPAN
                child.update_params()
                conv = child.eval_conv
                new = torch.nn.Sequential(conv, torch.nn.LeakyReLU(0.05)) if child.has_relu else conv
                setattr(mod, key, new)
    for mod in net.modules():  # RealPLKSR: varianta bez přepisování na místě (split + cat)
        if type(mod).__name__ == "PLKConv2d":
            mod.training = True
    for mod in net.modules():  # DDColor
        if hasattr(mod, "weight_orig"):
            torch.nn.utils.remove_spectral_norm(mod)
    return net


def biggest_buffer(model):
    """Největší tenzor v bajtech. Telefony často povolí jen 128 MB na jeden, podle toho aplikace volí GPU, nebo CPU."""
    graph = onnx.shape_inference.infer_shapes(model).graph
    return max(4 * int(np.prod([d.dim_value for d in v.type.tensor_type.shape.dim]))
               for v in list(graph.value_info) + list(graph.output))


def export(name, m):
    net = spandrel.ModelLoader().load_from_file(ROOT / "weights" / m["src"]).model.eval().float()
    photo = Image.fromarray(data.astronaut()).crop((100, 0, 356, 256)).resize((m["input"],) * 2)
    x = torch.from_numpy(np.array(photo) / 255.0).float().permute(2, 0, 1)[None]
    tmp = ROOT / f"out/{name}.onnx"
    with torch.no_grad():
        ref = net(x).numpy()
        net = simplify(net)
        assert np.abs(net(x).numpy() - ref).max() < 1e-2 * np.abs(ref).max()
        torch.onnx.export(net, (x,), str(tmp), opset_version=18, dynamo=True, external_data=False,
                          input_names=["input"], output_names=["output"], verbose=False)
    model = shrink_weights(onnx.load(str(tmp)), m.get("bits", 16))
    onnx.save(model, str(tmp))
    got = ort.InferenceSession(str(tmp), providers=["CPUExecutionProvider"]).run(None, {"input": x.numpy()})[0]
    print(name, "max odchylka", float(np.abs(got - ref).max()), "průměrná", float(np.abs(got - ref).mean()), "rozsah", float(np.abs(ref).max()),
          sorted({n.op_type for n in model.graph.node}), flush=True)
    raw = tmp.read_bytes()
    for old in OUT.glob(f"{name}.*"):
        old.unlink()
    parts = []
    for i in range(0, len(raw), PART):
        p = f"{name}.{i // PART}.bin"
        (OUT / p).write_bytes(raw[i:i + PART])
        parts.append(p)
    entry = {k: v for k, v in m.items() if k not in ("src", "bits")}
    return entry | dict(size=len(raw), buffer=biggest_buffer(model), parts=parts, version=hashlib.sha256(raw).hexdigest()[:10])


if __name__ == "__main__":
    path = OUT / "manifest.json"
    man = json.loads(path.read_text()) if path.exists() else {}
    for n in sys.argv[1:] or MODELS:
        man[n] = export(n, MODELS[n])
    path.write_text(json.dumps({n: man[n] for n in MODELS if n in man}, ensure_ascii=False, indent=1))
