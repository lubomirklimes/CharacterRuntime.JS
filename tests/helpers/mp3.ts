// A synthetic MPEG Layer-3 sound in a RIFF/WAVE envelope (format tag 0x55, MPEGLAYER3WAVEFORMAT): a 300 ms 440 Hz sine tone,
// 22,050 Hz mono, encoded at 32 kbit/s with the MP3 encoder of Windows Media Foundation (its ID3 tag removed). 994 bytes.
export const MP3_WAVE_BASE64 = [
  'UklGRtoDAABXQVZFZm10IB4AAABVAAEAIlYAAKAPAAABAAAADAABAAIAAABoAAEAcQVkYXRhqAMAAP/zQMAAEOhSfZ9PAABWVZSk',
  '5dsEMcJX9lIaDQSsAAAIiAP863acOhwgPAQBAEATPiA4UB/l38P8u/h/l/D/Ln+H+Xfw/y7+D+0u/h/l38P8uAAACACAOBweFw8A',
  'B4SJiSGWF5MJMvJz//NAwBcWUNaYn5t4AnGnYmZ5GoWGhZRvYWBiQJN1cHEgjFRERLj8Yo8n/SiPQi28br3BnVkS3xjGviO8pHef',
  'BMIA4z8RhAHBUU/4sKijRUCAAf////8f3HGzEhwFEPg4DjAMJjC8ADj/80DAGBKIToEf3QAClLow2AcCgErpl1DGf/saIJr36GK2',
  'UWGWvt20XxdcsKocKLKVe1YA0fpsa9aysu7f1tWAxAAAH22+2wFgf4IQvz11/D2RWSGR9f8TNEJ1u2/Qn+1ldqWkxptR5v/zQMAo',
  'DfA+dl4fXibVizXi9PX17dvpsm7m1d+syABY//+2/2EoLgMRBNhvkPnf6GCmecyU8uAkvis1EK1wEMmx5tCNHXZsxRiRRlCKZAs5',
  'KXL7wiReTvCmPsFv7tDMAFj/bb//4Rgn//NAwEsQOD56Xh9aJlYwKhPvXYcPBDtFA+xouzipg9ckUVVVWjvRtRtUlri7e9oXKVsL',
  'lHlxaUvXrhVjiVwQfGhIuLHiwfYVLrCKBwWDIoZYoMgAWBttttuBldqfqhEQdXN3n7P+UQX/80DAZROgPnpeT1oma6LvO8Af/97G',
  'PEd+X+r9f9EXun/2vn1qz8xHuS3k/7/W2vz/+3dEtRGOWRxoPYg6Q7iICKgAWB9tt/+BvW/3QCoe3dX4EP/DjVoo+d50Zf/wM2Zn',
  'GDXx76PNc//zQMBxEnLOcl7oRLv8vuRz8uf+n/8zZi3U9WYTHqM0zPUoRlDf7NTYz/NCz888rVey2Uzrup6x5PwU2rdBpMwATB4f',
  'b//+iFGTAZHAo1vkjPESCIubZko3irnrOAowKqAren2NuPqv//NAwIIWQuZyXuhGuy6LlvaxTEBRhoqkRB+FgerS1b94WLvRHHXX',
  'B4REThewAIhpIlDpqdFAzABY/////4GUnVh4hCneuyA8SFkjp9LZ///iRc5XFo9zH+Yxz63JpZ/h+r4nEdOytfX/80DAhBRgPnp+',
  'R14m9zrV2fjnAa0oWfl3/f7f790u2bu9755eeIOAutq1XSrUTYDMAEwh3////Ay3c3qSkgUa3jJzxMKFP3upwH/MwBSNEwIcFrpP',
  'bXVikr/+jAlJcpay1DU2EjjQqA==',
].join('');

/** The fixture's bytes. */
export function mp3Wave(): Uint8Array {
  const binary = atob(MP3_WAVE_BASE64);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}
