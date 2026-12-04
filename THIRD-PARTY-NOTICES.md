# Third-party notices

CharacterRuntime.JS is licensed under the MIT License (see `LICENSE`). It contains material derived from the following third-party
works, used under their own terms reproduced here.

## fdlibm 5.3 (Sun Microsystems)

`src/basic/values/fdlibm.ts` is a TypeScript translation of parts of fdlibm 5.3 (https://www.netlib.org/fdlibm/):
`s_sin.c`, `s_cos.c`, `s_tan.c`, `k_sin.c`, `k_cos.c`, `k_tan.c`, `e_rem_pio2.c`, `s_atan.c`, `e_log.c`, `e_exp.c`, `e_pow.c`,
`s_scalbn.c`, `s_copysign.c` and `s_fabs.c`. It implements the CharacterScript functions `Sin`, `Cos`, `Tan`, `Atn`, `Log`, `Exp` and
`^` (CharacterScript.md §11.4). The notices of the original files:

```
Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.

Developed at SunSoft, a Sun Microsystems, Inc. business.
Permission to use, copy, modify, and distribute this
software is freely granted, provided that this notice
is preserved.
```

```
Copyright (C) 2004 by Sun Microsystems, Inc. All rights reserved.

Permission to use, copy, modify, and distribute this
software is freely granted, provided that this notice
is preserved.
```

(`k_tan.c` reads "Copyright 2004 Sun Microsystems, Inc. All Rights Reserved." with the same permission.)

## Unicode Character Database 15.1.0 (Unicode, Inc.)

`src/basic/values/unicode-case-mapping.ts` is generated from `UnicodeData.txt` of the Unicode Character Database,
version 15.1.0 (https://www.unicode.org/Public/15.1.0/ucd/UnicodeData.txt, SHA-256
2fc713e6a31a87c4850a37fe2caffa4218180fadb5de86b43a143ddb4581fb86): the simple case mappings used by `UCase$` and `LCase$`
(CharacterScript.md §11.1).

```
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2023 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.
```
