"""Opt-in smoke check of configured providers. Prints no credentials."""
import asyncio
import json
import time
from pathlib import Path
from uuid import uuid4
from fastapi import HTTPException
from conversation import store
from speech import synthesize

async def main():
    folder = Path(__file__).resolve().parent / 'test-results'
    folder.mkdir(exist_ok=True)
    session_id = str(uuid4())
    rows = []
    for question in ('你怎么理解喜欢一个人，却不想回到原来的关系里？可以把你的想法说清楚。', '那你刚才说的这些，会不会把过去那些好的日子也否定掉？'):
        try:
            started=time.perf_counter()
            result=await store.reply(session_id,str(uuid4()),question)
            pcm,headers=await synthesize(result['reply'])
            row={'question':question,**result,'pcmBytes':len(pcm),'audio':headers,'totalMs':round((time.perf_counter()-started)*1000)}
            rows.append(row)
            (folder/'last-reply.pcm').write_bytes(pcm)
            print(json.dumps(row,ensure_ascii=False),flush=True)
        except HTTPException as error:
            print(json.dumps({'status':error.status_code,'message':error.detail},ensure_ascii=False),flush=True)
            break
    (folder/'provider-check.json').write_text(json.dumps(rows,ensure_ascii=False,indent=2))
    print('Completed provider checks:',len(rows),flush=True)
    if len(rows) != 2: raise SystemExit(1)

if __name__=='__main__': asyncio.run(main())
