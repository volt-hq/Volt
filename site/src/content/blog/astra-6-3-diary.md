---
title: "Astra 6.3 diary"
description: "I started writing about Astra 6.3 and ended up thinking about what I want to work on in Volt this weekend."
publishedAt: 2026-12-11
author: Jordan Hans
image: /blog/astra-6-3-diary-og.png
imageAlt: "The purple Volt logo above the title Astra 6.3 diary, beside a sketch of an open notebook."
tags:
  - ai
  - volt
  - diary
draft: false
---

This really isn’t going to be a completely coherent thought, just a few notes I wrote down throughout the day that I felt like getting onto paper.

As I’m writing this, OpenAI has just released Astra 6.3, which is neat. It looks better, obviously, and some OpenAI employees are saying users prefer the way it talks, which is great.

I found 6.2 Sol and Astra to be a major downgrade when it came to actually talking to the model. The work 6.2 produced was fine, but reading what it put out just made me feel like an idiot. It was like, “Yes, I can read these words individually, but together they don’t mean anything.” It was almost like a different dialect of English.

One of the biggest things is that `/fast` is free for the rest of the year, which is also great since these latest OpenAI models have been very slow compared to Anthropic’s.

Going back and reading that last paragraph, I think it’s funny that I said ONE OF THE BIGGEST THINGS is that `/fast` is free for the rest of the year when a whole new model just came out. It kind of goes to show that I’m getting numb to new model releases.

I just read that 6.3 can take in audio directly as tokens. I might try to build a small Volt extension this weekend so I can send it audio and play around with that.

Wow, Astra 6.3 is expensive, though! Granted, I have fast mode on and I should probably double-check the pricing, but the estimate for one `/review` on a smallish PR is sitting at around $18.

I just checked and that PR was only 71 lines! I was on `xhigh` as well, and it came back with three items. With Opus 5.5, a review usually came to around $4, give or take. I think Fable was priced about the same as Astra. Obviously, I’m using a subscription, so the price is a moot point, but it’s still interesting.

One thing I want to work on in Volt this weekend is having it automatically compact a conversation once you’re over a certain context threshold and your cache is about to expire. I think this will mostly benefit Opus and Fable. I can’t tell you how many times I’ve come back to a conversation I still need to respond to, only to see that the cache has expired. It hurts a bit.

I’m almost certain Claude Code does exactly this. I don’t think Codex does, though, since the default limit is still 272k tokens and the context stays cached “forever.” I should probably go back and update the cache timer in Volt for the OpenAI models. I think Volt still tells you the cache has expired after 30 minutes when it actually hasn’t. I should probably give that whole feature another pass.

I really don’t use Claude Code, Pi, or Codex anymore. I do try to use them once or twice a week, though, to see what I might be missing out on in terms of quality-of-life features.

One thing I didn’t think I’d like but actually love is tool summary compaction. So you send the model a prompt, and it does its thing, showing you everything as it goes. Then when it finishes, Volt collapses all that tool output so you can see the last message you sent and the model’s response. One of the guys on my team at work suggested I put it in, and it was pretty quick to add.

Overall, I kind of feel like my brain has been deteriorating over the last few months from being overworked and underworked at the same time. At least writing this gave it something to do.

Either way, this was a fun little project. I think I’m happier calling this a diary entry than anything else.
