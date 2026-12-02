# HIV Subtyping Using k-mers Higher Dimensions

Select k1–k8, k1–k10, k1–k12, k1–k13, k1–k14, k1–k15, or k1–k16.
Choose your existing Development rule folder with its NPZ files and subtype
lookup, and select an evaluation CSV containing a sequence column. An optional
subtype column is copied to the Excel report.

The app reads saved NumPy bounds in fixed-size blocks. It supports ZIP64 archives
and counts rules without loading a full bounds array into memory. Higher
dimensions can still take substantial time to decompress and score. Inputs
stay in the browser. Previously generated sparse rule folders are also supported.

To preview locally, run python -m http.server 8000 --directory dist.
