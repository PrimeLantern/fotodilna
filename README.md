# Fotodílna

Zvětšování a kolorování fotografií přímo v prohlížeči. Počítá grafika zařízení (WebGPU), fotky se nikam neodesílají.
Jedna aplikace funguje na počítači i v telefonu s Androidem. Po prvním použití běží i bez internetu.

## Spuštění na počítači s Windows

1. Rozbalte ZIP do běžné složky.
2. Dvakrát klikněte na `spustit.bat`. Otevře se `http://localhost:8765/`, použijte Chrome nebo Edge.
3. Nahoře má stát „Počítá přímo v tomto zařízení na grafice“. Pokud ne, aktualizujte prohlížeč a ovladač grafiky.

## Telefon

Prohlížeč v telefonu zpřístupní grafiku jen stránce s adresou `https://`. Složka `web/` je hotový web bez serverové
části, stačí ji umístit na libovolný hosting s HTTPS (zde <https://primelantern.github.io/fotodilna/>). V Chromu pak zvolte *Přidat na plochu*.

## Modely

| Volba | Model | Autor | Licence | Stažení |
|---|---|---|---|---|
| Rychlá | 4xNomosUni_span_multijpg (SPAN) | Philip Hofmann | CC BY 4.0 | 1 MB |
| Vysoká | 4xNomos2_realplksr_dysample (RealPLKSR) | Philip Hofmann | CC BY 4.0 | 16 MB |
| Úsporné barvy | ddcolor_paper_tiny (DDColor) | piddnad (Xiaoyang Kang a kol.) | Apache 2.0 | 113 MB |
| Věrnější barvy | ddcolor_modelscope (DDColor) | piddnad (Xiaoyang Kang a kol.) | Apache 2.0 | 232 MB |

Váhy byly převedeny do formátu ONNX a uloženy v 16 bitech (věrnější barvy v 8 bitech). Výpočet zajišťuje ONNX Runtime Web (MIT, Microsoft).

## Jak to pracuje

- Fotka se zpracuje po dlaždicích s překryvem, které se plynule prolnou. Paměť grafiky proto nezávisí na velikosti fotky.
- Model pokaždé zvětšuje 4×, volby 2× a 3× výsledek zmenší. Tóny se dorovnají podle originálu.
- Kolorování doplní jen barvu, jas a kresba zůstanou z předlohy.
- Když model na grafice selže nebo se nevejde do jejího limitu, přepočítá ho procesor.
- JPG si ponechá datum, fotoaparát a polohu z původní fotky.

## Úprava modelů

`python export_models.py` převede váhy ze složky `weights/` do `web/models/`. Potřebuje torch, spandrel,
spandrel_extra_arches, onnx, onnxscript, onnxruntime a scikit-image.
