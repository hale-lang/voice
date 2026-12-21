#!/bin/bash
# The tensorfold-mia runtime's engine archive (runtimes/tensorfold-dsv41-mia): DeepSeek-V4.1's native CUDA pair
# (tensorfold-dsv41 on rank 0, tf-dsv41 on the others) from upstream TensorFold at the commit Mia's AI Lab's two-Spark
# recipe pins, with that recipe's patch series applied, built from source for the DGX Spark (aarch64, sm_121), with
# the CPU tools and the reference files the node's prepare step runs offline, and what images take: the image codecs
# the engine loads and the recipe's vision encoder, the process that turns an image into the model's rows. Its layout is
# tensorfold-dsv41's.
#
#   build.sh SRC OUT
#
# SRC holds, as the workflow fetches them (each checked against its pin there):
#   TensorFold/  ashhart/TensorFold at the commit the recipe pins
#   mia/         MiaAI-Lab/DeepSeek-V4.1-Flash-1214-2x-DGX-Sparks at its pinned commit (its patch series)
#   xgrammar/    mlc-ai/xgrammar at v0.2.8, with its submodules
#   reference/   ashhart/TensorFold at 0.6.0's commit, unpatched (the Triton kernels' and RoPE's Python source)
#   recipe/      the reference tools' files at their paths in jayleaton/deepseek-v41-tensorfold-spark
#   codecs/      libjpeg-turbo's and libwebp's source releases, as the recipe's zig/Dockerfile pins them
#   licenses/    the license texts the vision encoder's sources carry, from where they come (each checked below)
# OUT gets tensorfold-<version>-linux-arm64.tar.gz and its .sha256.
#
# Run inside the CUDA image the runtime pins (its nvcc, its glibc), with zig on PATH. Nothing here needs a GPU or,
# once SRC is fetched, the network. Every file taken from either recipe is checked against its sha256 below.
#
# Not taken from the recipe: video (tools/vision/video_frames.py, and the PyAV its zig/Dockerfile installs for it).
set -euo pipefail
src=${1:?SRC}; out=${2:?OUT}
: "${TENSORFOLD_VERSION:?the runtime version, e.g. mia-1.5.2}"
: "${JPEG_TURBO_VERSION:?the libjpeg-turbo release, e.g. 3.1.4.1}" "${WEBP_VERSION:?the libwebp release, e.g. 1.6.0}"
engine=$src/TensorFold; mia=$src/mia; xg=$src/xgrammar; ref=$src/reference; recipe=$src/recipe; codecs=$src/codecs
nvcc=/usr/local/cuda/bin/nvcc

# What the archive takes from the reference tools' recipe and the engine beyond the engine's own build, by sha256,
# as runtimes/tensorfold-dsv41/build.sh takes them: the tools are jayleaton/deepseek-v41-tensorfold-spark at
# c2ff5c723979b258dd40dbbc8177d19b2911ee45; the patches are the three its scripts/fetch-reference.sh applies to
# TensorFold 0.6.0, read from its commit 391d677b300d9b53e64f4265a261c0b329ea58e0. Mia's recipe fetches the same
# (scripts/config.sh REF_*, scripts/generate_assets.sh).
(cd "$recipe" && sha256sum --quiet --strict -c -) <<'EOF'
2d222b77fbca86f52357488f134b2ebb06314d736ca215989f3eca19afa7e933  engine/zig/tools/zig/triton_fill.py
e19139f34b80c9a51675e4199e358d48965e380d66880266845775b70095868e  engine/zig/tools/zig/dsv41_m1_capture.py
a0abf26fa12fed406bf903650a1d4951fde727071a88d921ea0ae9f7672fa863  engine/zig/tools/zig/dsv41_rope_tables.py
566592311dd60bf129a4a80210830136e123de86c849189641bb1619803dfce3  engine/zig/tools/zig/dsv41_triton_options.json
8ea4f1e8780191337d39a3175b3bc81eca98404919426ea11df78948776fb7f5  engine/zig/tools/zig/dsv41_triton/dsv41_zig_triton/__init__.py
548909137abd1047810c70e0df1dc418b59e2f77984cc5bdc8f5ad37904579b3  engine/zig/tools/zig/dsv41_triton/dsv41_zig_triton/dtopk_b.py
91ea7ca042b55e41ba2943e0f4d63a5e240f4590c27944685a092a9e506004ef  engine/zig/tools/zig/dsv41_triton/dsv41_zig_triton/scores_b.py
95e23aececd0267e9d36b3a5e105a7fd9a286525bac8dbdd8f1af8affdce2aad  engine/zig/tools/zig/dsv41_triton/dsv41_zig_triton/stream_rb.py
cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30  LICENSE
3e9a5fe32d9dc4fcab714ce39e03ca3a3a362c525a1bc6371876d0516f8f20d8  NOTICE
6533f2922baf88e23166ad60fa807e5d37c34939b2ef7ea2b61e3294ce7a39d3  engine/zig/NOTICE
be6a9ee4462784a762b21790954b8e76c4dcacc9fb6da2a40d03a8a9bddec93e  engine/zig/LICENSES/MIT.txt
e6d83093bd29fb41d406487ce4abe48a0c0a9bee23998fd4758b195d4c9ce625  patches/0001-spark-stack-060.patch
f03c5095e529d88ac778caba79d8f6d396ed4ad76c744469fc7940643059088d  patches/0002-deepseek-v41-family.patch
76f147c74337aab4e419753842b7116d7040d958ade733972dace4dc4b69e553  patches/0003-dsv41-literal-added-tokens.patch
EOF
# Mia's patch series, its vision encoder and its notices, from MiaAI-Lab/DeepSeek-V4.1-Flash-1214-2x-DGX-Sparks at
# f8a363081c04248f061b7432c17afa0036156c00 (tag v1.5.2): every patch its zig/Dockerfile applies, in its order, and the
# encoder's files as its start.sh runs them (tools/vision: the encoder, its truncated-JPEG fallback, and DeepSeek's
# reference vision modules beside it)
mia_sums=$(mktemp)
cat > "$mia_sums" <<'EOF'
cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30  LICENSE
97c443097c5f07ad511b67bf41471d0048caf47b09c1a4bb6492d96d4a2e6f58  NOTICE
000f367685051661adbb7347fb6ea32e1eb3406c7b875faa403dbecc688ff481  zig/patches-upstream/0001-float-linear-engram-wkv.patch
2e8393c896f75d9c8a9ef2cc508f9ded4aef0d2e61f231d32bc9928f3600f58f  zig/patches-upstream/0002-exl3-v2-markov-and-ape.patch
806850665c575a84e29aa9fb8e6208fd6e0aa54610fa8b12faa6a906704bed32  zig/patches-upstream/0003-gpu-gumbel-and-nucleus-sampling.patch
4b29ed2d1a68af351288fa1288fbc980c7b8e6d48e0830e838f271b24287dd30  zig/patches-upstream/0004-wire-x3gm-v3.patch
a9a0584c8a788437e5de66b123a2df737d43af245387e35e665c8841a0c3a899  zig/patches-upstream/0005-fast-plain-bf16-cublaslt.patch
23103680236f12d5b25778f1f56c002c400995a1492a038dcd2d286559a81999  zig/patches-upstream/0006-calib-cache-identity.patch
e979c358c396ef817030b4f875ec59f9437c0be0fc1626a8995fd2e0b48fe269  zig/patches-upstream/0007-fast-ds-cands-and-graph-cleanup.patch
224f32a40b0edb9bd926fd172a202d8afed140de9a2b0364ddfce2109c467e5b  zig/patches-upstream/0008-attn-split-thresholds.patch
84fbc622bb9d1cc3e4fe0ce7b36a0b66aa33d8c95246073e05388cdc0cfbabe1  zig/patches-upstream/0009-fast-sampling-and-draft-chain.patch
f4473ddb1d499688ffeb7d77e6c0a256fca8d1b2807023486f599f566912e35a  zig/patches-upstream/0010-gumbel-margin-calibration.patch
1d5dc821f10497c7292f37a6a4a908ff510fce245439cede86a2d8c83664ff31  zig/patches-upstream/0011-shared-first-uids-ordering.patch
0c482e28cc2289bd9ee339005a0352cbfe0270a5b5a0dc2b443409251876b129  zig/patches-upstream/0012-fast-batched-gpu-nucleus-and-coalesced-chain-dtoh.patch
07e5e243cb97f657b14760396221f2ec625ec1a22c1d08c5c5047b8b929e2db8  zig/patches-upstream/0013-r10-graph-bucket-and-stabilized-calib.patch
ab08dd3f0456c0baa1c0b61c57c0676934793e7b546a2d3b8743f23586d124b8  zig/patches-upstream/0014-adaptive-bypass-and-diag.patch
ca03498651d3c5d12ec4985babe2aef91b2fcef26714d0c60d8e266212a35322  zig/patches-upstream/0015-reindex-bucket-nk-cap.patch
2aecd14f2641f8a1864103b5c55d83393c3c6a79f33e096abf311c1336236cef  zig/patches-upstream/0016-x3ld-epi-expert-grouped-grid.patch
23c6ad9fcc38a1ba07645ea5a1f19deab9c49d901d32be989463584baa5f0bd6  zig/patches-upstream/0017-generalized-bonus-counterfactual.patch
7319ffb4e5d9c26c96f4916656802332dcd028c8d7a83c1d4088b46dbbad026e  zig/patches-upstream/0018-dspark-r1-and-lanes-main-proj.patch
62664e4aab6bf4056e8601c9088e9f611019b2072f95fdfdfa2aac45b470571c  zig/patches-upstream/0019-pfdense-k10-wave-fill-and-nst2.patch
dea877ca85c7dd74f977178cbe496e6efa71a1ee00327f2980b09617f5f61739  zig/patches-upstream/0020-attn-split-p2-80kb.patch
ca0d27dd12d36c7bcecbd718b7cb866ccf47a9a080a29dc566efe517bc4f4beb  zig/patches-upstream/0021-dense3-gb10-splitk.patch
14b72b4db9f1136e0b80916f7cd60036a4436b82b1f059e6b613f741a976513d  zig/patches-upstream/0022-gb10-l2pf-tuning-and-f2-stripes.patch
ad422eabee26da3114a52eae1403cd68f75f062eb9846a4f1d2065b747be3c9b  zig/patches-upstream/0023-proposal-markov-calibration.patch
302cd2fef6ad3bc498cec4a8df0395569845e8315516b2e5108ce6f15cce1326  zig/patches-upstream/0024-dspark-width-knob.patch
4371aab07f54fb32d38eac029e2d4eab1e05338b221dd6bada25581bf36db895  zig/patches-upstream/0025-roce-single-hca-32kb.patch
47ccb703e9c11f34dc25c97501f7fe6bdb4fc8292fc465a4cb480484d0212527  zig/patches-upstream/0026-pfdense-fp8-qmma-mul1.patch
5c05ce4069bda8c4ba74b3f013c89a6d677b95ccca1b2d52168e854945178c7d  zig/patches-upstream/0027-exact-maximal-coupling.patch
9a8f82caf61d20143687e185cda559781753454f54f6e5f2b618e41e487de871  zig/patches-upstream/0028-revert-biased-exact-mc.patch
9ed7288b62004010bb0e440e74c02dc0c12dd184cefb0140cef9cd43fd4aca03  zig/patches-upstream/0029-roce-single-hca-4kb.patch
87f7961648bc45e3feb7b60faa9e9f9fa6b188628e6240f1b26557696c78aecb  zig/patches-upstream/0030-dense3-gb10-k2-8-and-l2-discard.patch
c6a31a0b0efbb2e0efadef704301ba8755fb87faece388f9920543f8682f595b  zig/patches-upstream/0031-x3ld-epi-l2-discard-vec-rot-and-topp1.patch
240ecc8b43cd5acc1b8e4847ade3b299cb2b3745ee093c4c5b637ddbb0518dfb  zig/patches-upstream/0032-pfdense-fused-rot-quant-e4m3.patch
0e709ca8bd50711737ebae1885f2cf96a701a83293621b88ef0ea9d50fa43fdb  zig/patches-upstream/0033-dense3-woa-wob-rot-fusion.patch
f7e7f00cec39939e20e0f8871625071db16be8d3a511de36d6afd66e6d5a2264  zig/patches-upstream/0034-dspark-adaptive-two-width.patch
6328fe9dbe8f68066e5cce694eddf9ee6d7f3e090713dd693f5ce5e8dcce5e3c  zig/patches-upstream/0035-engram-wkv-shard-per-site-l2pf-and-calib-id.patch
1a99d31768beedf214a6cc7470f1d7accc467db142dbeb453d3889cfbc259be1  zig/patches-upstream/0036-dspark-direct-dsw-calibration.patch
1f9063f908f650b8981487c5f6eed92536873be013d61a6f43853f4417537178  zig/patches-upstream/0037-dsv41-exact-Tier-1-255-prefix-8-step-bitonic-merge-u.patch
30b8686cdfa2c79c18c5984f2c9ade89147bad817ca18109978d4be76be8fe90  zig/patches-upstream/0038-dsv41-attention-a.po-L2-discard-SWA-need-1-direct-SM.patch
0ef3d9808d8792f69f9823fe3939bdaa549e7a0d2f7abf8f48373692a55617cd  zig/patches-upstream/0039-dsv41-L2PF-X-site-reorder-warming-critical-path-ix_w.patch
13c5bdb7b24c1826318ac83a2e2b77d0514dd01fca07b369212e59a835492c78  zig/patches-upstream/0040-dsv41-100-unbiased-GPU-Exact-Maximal-Coupling-TF_DSV.patch
7898de50c9bf32f2ba0fb3ee4ce01f19f3b352dd8a8db4f7d7da3b170d45d89f  zig/patches-upstream/0041-dsv41-first-position-6A-Markov-rescue-on-512-partiti.patch
64dca52c43e417ea4b9c1d58a217e8328593744b4a16ca68a52babcec3ebe4c9  zig/patches-upstream/0042-dsv41-register-v9-env-knobs-bump-calibConfigId-and-c.patch
f0ec596c49e68190f706925aa7bd9c475b7611a0a4fa6a3a55a305c48379b441  zig/patches-upstream/0043-dsv41-Codex-R2-audit-fixes-EMC-SMEM-race-RNG-indepen.patch
fca8829d422f2bbba6687cf46a64a0f3b8af352fc999a140aae26fdad41ad428  zig/patches-upstream/0044-dsv41-full-vocab-Pos-0-Markov-scoring-all-position-w.patch
ce82ce779a3624b1133cffb5e2a3b8f66a855ffbcb9acde63ac7ae2962f23ccb  zig/patches-upstream/0045-dsv41-exact-nucleus-certification-ordering-before-de.patch
c218dd1bd5f844f3a59816351940114e65771c4f37ae968a82e1ae009d707bea  zig/patches-upstream/0046-dsv41-Engram-bounded-bulk-admission-demand-first-que.patch
0cd39087330833fba37d7aa8faec43d6672d126e513a1fceebb5bccbb3513d6b  zig/patches-upstream/0047-dsv41-graphed-two-rank-full-vocab-keyed-Markov-Gumbe.patch
511770e6b93dcb07ec9e9794ffdd80b4cc2786007152818201d03a175c2f4114  zig/patches-upstream/0048-fix-engram-dspark-512-entry-io_uring-reapReady-split.patch
f9be91474af2c297ebfcdd1a99daff3c507a3757afd4cb8a08e3efeb6300c92b  zig/patches-upstream/0049-dsv41-interleaved-burst-immune-sampled-D-S-W-V-S-R-c.patch
49fb879e14081f08cf2ef798b07f3b80a6926fdb3196c2687f6c22a1d1df9057  zig/patches-upstream/0050-dsv41-0050-short-context-indexer-skip-dsv41_iota_vis.patch
d9706572f272c84d99b981ce103e22beb260ce685c6b3aa49f254d43c3d1ca18  zig/patches-upstream/0051-dsv41-0051-zero-tombstone-backward-shift-Engram-Reco.patch
de1a78c92a3b971056ab24c584954d5b811e98161e390d081498c5138f66a2cc  zig/patches-upstream/0052-dsv41-0052-width-indexed-DSpark-portfolio-W1-W2-W3-W.patch
6f30b72a232f788ae791fb3d9cbd81c92af71f89a99ceccc8f87a4b8c63b6b67  zig/patches-upstream/0053-dsv41-0053-DSpark-paced-L2PF-O-F-X-HEAD-with-Runner..patch
b6e74f927ea43f1a1db3a21712072d50a9303f7f7e4a6571bc5e637fa8189467  zig/patches-upstream/0054-dsv41-0054-selective-DSpark-EXPERT_TOPP-with-anchor-.patch
8d7079251582101b1e62703370e15817308b44f8627446ba27c4090a3cf1eacd  zig/patches-upstream/0055-dsv41-analytic-K-64-short-prefix-draft-nucleus-in-FU.patch
6fa7050c7d713181e17b1fff9d27806a9eafde9f8a7006b0d6f194a1ad8ce12e  zig/patches-upstream/0056-dsv41-0056-bucket-aware-verify-pricing-direct-V-9-V-.patch
e1ff66356ce8dd4f13b1e600c55e8835d805cada034a15937180bb4514703e2a  zig/patches-upstream/0057-dsv41-0057-active-inference-only-NVMe-APST-keepalive.patch
70af1b08348d289c00f1df801f7ef8c6b71cd6382fc55a105e80ef5f123ea8e7  zig/patches-upstream/0058-dsv41-0058-bit-exact-post-final-attention-W-3-J-2-ro.patch
805ff17affc3771a4206a0662718644c8eeb51f3d0d8a120ee4ab7a7adf4a23b  zig/patches-upstream/0059-dsv41-0059-ALL4-mHC-boundary-single-fused-deferred-p.patch
3958e169e5b5cea79ac3d74e0c8f996ff2722e86455b7ce05d761b4facc7b126  zig/patches-upstream/0060-dsv41-0060-lossless-272-B-row-BF16-u16-target-nucleu.patch
a5aaee58b150bd7cd9482d47e10dd1cb936a4a559acbeb415be0e25e85a86f93  zig/patches-upstream/0061-dsv41-0061-paired-gate-up-expert-rot_in-4-warp-CTA-s.patch
97b033f5ddb03375305d16aa6f4ca9151aa52116bc150e7530be69625b7dcf2e  zig/patches-upstream/0062-dsv41-0062-fuse-target-head-EXL3-BF16-kit-logit-roun.patch
783a3d08a968a70a5097b1143f74912680ed1076da9928135235dc37a958a4fa  zig/patches-upstream/0063-dsv41-0063-exact-physical-R-9-verify-graph-bucket-an.patch
0faa8b2133a5ee9140998b681f8b9327aac8aab822f71d9fa6377530d3b5c2be  zig/patches-upstream/0064-dsv41-0064-dedicated-narrow-only-router-RT-9-10-12-s.patch
5af37522d34cb39965db0b796bffd5b6537a7afdda78fef88ed8cdfccc9b03d5  zig/patches-upstream/0065-dsv41-0065-dense3-single-pass-epilogue-for-M-9.12-MI.patch
66992e55c25c9d38e7bd91e30ea41261c607cec322dcd1ad2bf71b27719b3ce3  zig/patches-upstream/0066-dsv41-0066-analytic-K-64-soft-nucleus-survival-fallb.patch
e63e63d84f3c33db7d7d4948e24666e901656adc87c059e5e7c435af90f1b4ef  zig/patches-upstream/0067-dsv41-0067-backbone-only-min-rows-gating-for-0059-an.patch
d36a7bcc2b60f1a9dbf37b8cafc59d25878c60693f4471ac3340f417167c6d90  zig/patches-upstream/0068-dsv41-0068-codex-r2-fixes-nuc64_merge_v2-ABI-inside-.patch
fc1350df130710eb1ead6fde0d339f4d4c5c4734528e3fda08dd47d44224afd9  zig/patches-upstream/0069-dsv41-0069-refresh-CUDA-contract-records-for-0059-00.patch
6c5c98c74ad42e4a75f3a907b3e552ce73a08a854fc992acd28fd82e71dcd017  zig/patches-upstream/0070-dsv41-0070-FP8-E4M3-UE8M0-Markov-W2-for-FULL3-FULL5-.patch
6f96246ce87b14ccacf79a415ed8f69db0a7e217c81ec8f92ec28ec71c49c68e  zig/patches-upstream/0071-dsv41-0071-wire-TF_DSV41_COPY_FIRST-to-skip-DSpark-p.patch
58a5c8a6fdf1bace12135995f0f2c35ca64860e29a15a998b7a7ab9c776b04ca  zig/patches-upstream/0072-dsv41-0072-OpenAI-prediction-field-copy-drafting-TF_.patch
47c8c9336b0075492f00902cf817bf1e68198ec6cc5df565eeaa0cd6f5cb1d1c  zig/patches-upstream/0073-dsv41-0073-1214-tokenize_prompt-grounding-markers-un.patch
b23464d17040cba95cdf8d68810c932c5b182561b1715825699574604ef4a14d  zig/patches-upstream/0074-dsv41-0074-CUDA-vision-hooks-sidecar-bridge-for-up-t.patch
8274493609ff0f0029d8926e193afc75e765593bec44a4ba823de9cadb388bdb  zig/patches-upstream/0075-lanes-0075-skip-shared-re-probe-when-family-trim-pol.patch
13da36f08217e769cdfcfb2c6e01235f72fa283c9e047ed4519351fa67ff9fe4  zig/patches-upstream/0076-dsv41-0076-resume-and-save-text-prefix-before-first-.patch
b10e57c6b2e0480bdc66a5dacdff5700cdbb2237b374219a071bad126b39c9e0  zig/patches-upstream/0077-dsv41-0077-adaptive-prefill-chunking-admission-fairn.patch
a65e41d0bb08324d2c3b3fac7545e37115139e2f18314aa76ddc6d2aa6f99052  zig/patches-upstream/0078-server-0078-TCP_NODELAY-on-HTTP-sockets-and-bounded-.patch
cfdea4d95483dc17410cff48951a3d840a0c792d270414046f8dff620cc55789  zig/patches-upstream/0079-dsv41-0079-fix-ced-encoder-deferred-mhc-await-and-plain-blas-ws.patch
c50fb531ea2efa73c42fc61e7ff5a1858d6c000f3d16c554ff6a211eafa1928b  zig/patches-upstream/0080-dsv41-0080-bound-host-program-caches.patch
2475f1819236790abbaf23fb9a04b10b9fc0512811636f9b6968b90ef79b1a31  zig/patches-upstream/0081-dsv41-0081-native-CUDA-image-routing.patch
d7017ccd30711f658689a41e2dd3c506ecd01c9da382ee3aca88876f7f72df65  zig/patches-upstream/0082-dsv41-0082-video-frame-budget.patch
1117ea93ec9afb1599754d17d4e8a973ebcdbea014180f7cf9f36f3cfbd749ad  zig/patches-upstream/0083-dsv41-0083-roce-boot-barrier-and-agreement-check.patch
279fac6dea069bb491f3ee888f4e13d6231b4eba8113011a22fd9b8e996010fe  zig/patches-upstream/0084-dsv41-0084-TP-transport-failures.patch
ea7146aaf11188f9ca8fba423d18c1a37a96035b4b813258c968182384ca132f  zig/patches-upstream/0085-anthropic-budget-default.patch
ad65d94ece5af900e6d61d426c318dfebc70446185e483b16fc4368021e719c3  zig/patches-upstream/0086-dsv41-0086-whole-reply-withholds-unparseable-cut-call.patch
ee900c045ca12e28527cbf07676101d9aee6ae14a747e2149d2ea90b4040c8f5  zig/patches-upstream/0087-dsv41-0087-bounded-vision-sidecar-health.patch
7acba3baad8cf9afbea70b43c7c102ca795e2e10e4b24d4ce0e1ac86b5235b98  zig/patches-upstream/0088-dsv41-0088-image-prompt-cache.patch
080d1e20a499301221b1e45cc9a9e3e734fa75f836171438e9011d311ce5a2d4  zig/patches-upstream/0090-session-marks.patch
b944da68f36c6994d7c918b57769fb23a71ffc5b64ce1318d6b681aa81e6a8e4  zig/patches-upstream/0091-prefill-pieces-on-marks.patch
dc25d74def3a0d2e4474b19873a57458949765dfcc0f773475c7f99f19c5768e  zig/patches-upstream/0092-marcas-nos-pedacos.patch
75705f0f3398869ab34b055edcc70bfa290acd03b188b4c5aeb2baf8cce34a8f  zig/patches-upstream/0093-dsv41-0093-codex-v142-review-fixes.patch
1118a490853cc00cd8db5c545cdcfb1212fc4a4897c0e661399269dc0e243b36  zig/patches-upstream/0094-dsv41-0094-open-engram-before-check.patch
bab291e1ce62e8350b28accfd890bfe8a95f0a49178d87d349ed0f4a2ae2341b  zig/patches-upstream/0095-dsv41-0095-per-stream-pfd-fp8-scratch.patch
fdad6f4ce781aeacc4a2adf6c440bed7bbb2bd47f4ef02d39919ccef811a64e7  zig/patches-upstream/0096-dsv41-0096-vision-retry-connect-after-missed-probe.patch
1353da60e3ab658acf3f97018141921e1abc31efd5ecc1f05581b016e3be75cc  zig/patches-upstream/0097-server-0097-pace-live-deepseek-text.patch
1aa67dbf76cb1186aaa672260c626859009a0f01790e7c3e64216e432a3db8fb  zig/patches-upstream/0098-dsv41-0098-publish-prediction-capability.patch
f025a39cbdc97834bcedcef8d8706d8ccd7094db7e476ed682a9adc581193e87  zig/patches-upstream/0099-dsv41-0099-prefill-oldest-share.patch
6f68119ba48ad5440d0cb9276d91a61e31bdfc1525a84b94cd5189b869d0fb8e  zig/patches-upstream/0100-server-0100-dsml-malformed-param-recovery.patch
9294a0df62b8a59f1ec2140e155ac3bcf55fe497eeb5b17ee055c18d218a5d52  zig/patches-upstream/0101-dsv41-0101-session-marks-media.patch
2cdfe5d26850a8410e5c0b58b6c20a0f80cdba9e0c51279efb34b81ecfdac36d  zig/patches-upstream/0102-dsv41-0102-vision-marks-decode-budget-test.patch
0055b5fe1e96f5c2f416bddf4e4684ab6493c108807591c4d493a1d00e76232a  zig/patches-upstream/0103-dsv41-0103-host-bf16-fixtures.patch
92f4b88d64d4ea56e66da15008da19cbf3de035c26a38a5f436378f4a5c18940  zig/patches-upstream/0104-dsv41-0104-host-1214-launch-contracts.patch
489f3650f6f87857653601290f5789beecf413c3c028564d57b497efcd53e8b5  zig/patches-upstream/0105-sessions-0105-idle-recency.patch
db7cdd6456ffae01a55190d1f8a118bd800b6157ecf32b91a61d4c31d7175b9a  zig/patches-upstream/0106-server-0106-effort-budgets.patch
c19e46ee61c03195b91c361a8f9e6f01f8a63b414a9681a52b5ef3d1e9f797c7  zig/patches-upstream/0107-dsv41-0107-short-shared-prefix-fallback.patch
c85bf74880e86fee3121a11044994c9753806c5b2fb55ed20d675c4636241b66  zig/patches-upstream/0108-server-0108-hide-dsml-opener-at-token-limit.patch
bf596bc499d4c2c87a02ca3341f87ad9898f47f092c3d80a54658f09fc1e4590  zig/patches-upstream/0109-dsv41-0109-topk-max-ept-45.patch
40391b91b7e2d66f0e19fab81a93de03340627de26c16946167bfcdb18806658  zig/patches-upstream/0110-dsv41-0110-exl3-l2-evict-hints.patch
7eb21e42c4e2d88d3b42a14d9819b3f22ff0a1f98da80ff42bcfb05063d1cbce  zig/patches-upstream/0111-fabric-roce-0111-thread-domain-extended-verbs-inline.patch
b7931245574f97c79064844a719f4752359964b90bed67af6ef8825fa872b668  zig/patches-upstream/0112-dsv41-0112-omit-unused-ix_wq_b-from-decode-site-.x-L.patch
8b5e7b1d1bbde1d7be98c147a1c6a92f4298905edb0fe34ee9f009f6f342d4fc  zig/patches-upstream/0113-dsv41-0113-bound-Engram-io_uring-flushSq-deadline-wi.patch
5f042f7e42cfdbb895414b7bcd926cd53184ce1cc6f554ea653dcee282872bfb  zig/patches-upstream/0114-server-0114-tool-choice-none-keep-prompt-tools.patch
223e62332c280e68267ef2dba4f68741347d3fcd58baf22efb4aa1b9ccabca1c  zig/patches-upstream/0115-dsv41-0115-preimage-swap-snapshot.patch
561f8ba5003df3a0ebd770f5008900fb650767b09a6b9e7832fb0fbcd998009a  zig/patches-upstream/0116-server-0116-dsml-nested-markup.patch
286162a5e663134aba102704a16599c74200f50d4182492187dfc803eba55d64  zig/patches-upstream/0117-core-0117-deliver-decode-before-finals.patch
26a970faa2d7829e2ce12e708a983c40be99e7a832ce2cb30ef96490c669f71d  zig/patches-upstream/0118-dsv41-0118-vision-image-read-deadline.patch
2b4cea324b90d2948d2bac28ef00627c8baf976c135dab78e5c96bf62b2d784a  tools/vision/vision_encoder.py
a08b2e2925ddf54393cdfb6e674a607009b63701c024f018e627762bb346446b  tools/vision/jpeg_recovery.py
5d49edc196a4ef22384abe76d35a40098cbe1e74b586c8f66a2edff4f076b26c  tools/vision/inference/vision.py
0884642de9afb4c4d18f8094cc6867b553a76c49b57818a1dd3107e0c54fd85e  tools/vision/inference/image_processor.py
2e84f45cf1dac8c7fcbb200e96667d4b913275690668ed496f24c7747207a809  tools/vision/inference/config.json
EOF
(cd "$mia" && sha256sum --quiet --strict -c "$mia_sums")
# the series is the whole of the folder: a patch the recipe adds is a new pin here, never one left out
listed=$(grep -o 'zig/patches-upstream/.*' "$mia_sums" | LC_ALL=C sort)
held=$(cd "$mia" && find zig/patches-upstream -maxdepth 1 -name '*.patch' | LC_ALL=C sort)
[ "$listed" = "$held" ] || { echo "the recipe's zig/patches-upstream differs from the series pinned here" >&2; diff <(echo "$listed") <(echo "$held") >&2; exit 1; }
# and the encoder is the whole of its folder, less its tests and video's decoder: a file the recipe adds is a new pin
vlisted=$(grep -o 'tools/vision/.*' "$mia_sums" | LC_ALL=C sort)
vheld=$(cd "$mia" && find tools/vision -type f ! -name 'test_*.py' ! -path tools/vision/video_frames.py | LC_ALL=C sort)
[ "$vlisted" = "$vheld" ] || { echo "the recipe's tools/vision differs from the encoder pinned here" >&2; diff <(echo "$vlisted") <(echo "$vheld") >&2; exit 1; }
# The license texts the encoder's sources carry, from where they come: DeepSeek's (MIT), from
# huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214 at 1589ebaad349c28fa53ee02584ff0b48c1728522, whose
# inference/vision.py and config.json the recipe's are byte for byte and whose image_processor.py the recipe's changes;
# and blaesus/dsgx10's (MIT) at bc46ad23a3293aa681623b51c74ee0d02e57bcd8, where the encoder began, the same text byte
# for byte as the LICENSE of the two projects the recipe names for the encoder and the JPEG fallback
# (MiaAI-Lab/DeepSeek-V4.1-Flash-1214-4x-DGX-Sparks, Picom-code/pico-dgx-ds4).
(cd "$src/licenses" && sha256sum --quiet --strict -c -) <<'EOF'
f2c6c602815669d292889e5be8c802f2ed950653b77999b1584e8e6aed25d040  deepseek-LICENSE
fb9c7ecee826335f6014f5f2040b5abe132a86aa6e43f1545bb1e5db19cea16b  dsgx10-LICENSE
EOF

# The image codecs the server decodes a request's JPEG and WebP images with (zig/src/core/picture): it loads
# libturbojpeg.so.0 and libwebpdecoder.so.3 from lib/ beside its folder at the first such image, and refuses that
# format by name unless each is the release it pins (libjpeg-turbo 3.1.4.1, libwebp 1.6.0). Built as the recipe's
# zig/Dockerfile builds them, shared libraries alone, from the source releases the workflow fetched and checked.
cbuild=$(mktemp -d)
tar -xzf "$codecs/libjpeg-turbo-$JPEG_TURBO_VERSION.tar.gz" -C "$cbuild"
cmake -S "$cbuild/libjpeg-turbo-$JPEG_TURBO_VERSION" -B "$cbuild/jpeg-build" -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX="$cbuild/jpeg-turbo" -DCMAKE_INSTALL_LIBDIR=lib -DENABLE_STATIC=OFF
cmake --build "$cbuild/jpeg-build" -j"$(nproc)" --target install
tar -xzf "$codecs/libwebp-$WEBP_VERSION.tar.gz" -C "$cbuild"
cmake -S "$cbuild/libwebp-$WEBP_VERSION" -B "$cbuild/webp-build" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON \
  -DCMAKE_INSTALL_PREFIX="$cbuild/webp" -DCMAKE_INSTALL_LIBDIR=lib -DWEBP_BUILD_ANIM_UTILS=OFF \
  -DWEBP_BUILD_CWEBP=OFF -DWEBP_BUILD_DWEBP=OFF -DWEBP_BUILD_GIF2WEBP=OFF -DWEBP_BUILD_IMG2WEBP=OFF \
  -DWEBP_BUILD_VWEBP=OFF -DWEBP_BUILD_WEBPINFO=OFF -DWEBP_BUILD_WEBPMUX=OFF -DWEBP_BUILD_EXTRAS=OFF
cmake --build "$cbuild/webp-build" -j"$(nproc)" --target install
jpeg_lib=$cbuild/jpeg-turbo/lib/libturbojpeg.so.0; webp_lib=$cbuild/webp/lib/libwebpdecoder.so.3
# each is the release the server pins, by the test it makes: libjpeg-turbo's version string, built into the library,
# and libwebp's WebPGetDecoderVersion
grep -aq "libjpeg-turbo version $JPEG_TURBO_VERSION " "$jpeg_lib" || { echo "$jpeg_lib is not libjpeg-turbo $JPEG_TURBO_VERSION" >&2; exit 1; }
python3 - "$webp_lib" "$WEBP_VERSION" <<'EOF'
import ctypes, sys
lib, want = ctypes.CDLL(sys.argv[1]), sys.argv[2]
v = lib.WebPGetDecoderVersion()
got = f"{v >> 16}.{(v >> 8) & 0xff}.{v & 0xff}"
if got != want:
    raise SystemExit(f"{sys.argv[1]} is libwebp {got}, not {want}")
EOF

cd "$engine"
[ "$(zig version)" = "$(cat .zig-version)" ] || { echo "zig $(zig version), the engine pins $(cat .zig-version)" >&2; exit 1; }

# The series, in filename order, as the recipe's zig/Dockerfile applies it: each must apply whole to the tree the ones
# before it left.
for p in $listed; do
  git apply --check "$mia/$p"
  git apply "$mia/$p"
done
# Then voice's one change to the tree, to a test the recipe's build does not run: 0112 adds a setting to the engine's
# table and leaves the host test counting that table at the count before it (env-test-count.patch). Nothing built
# into the archive changes.
git apply --check "$(dirname "$0")/env-test-count.patch"
git apply "$(dirname "$0")/env-test-count.patch"
# the engine's own signature table of the reference kernels (tf-dsv41-assets aot-needs reads it), which the series
# leaves as upstream has it: the reference tree's kernels are still the ones it names
(sha256sum --quiet --strict -c -) <<'EOF'
6cd3c440811dc2907fc54220623e5734d643c8d3f65d41bf199a1072c7f7d5e6  zig/src/families/deepseek_v41/fixtures/aot-sigs.json
EOF

# The installed pair and the grammar library: upstream's release target (aarch64, glibc 2.28, the baseline CPU), the
# family's kernels for sm_121 only, ReleaseFast as the recipe's zig/Dockerfile builds them (its measurements are of
# that build).
target=-Dtarget=aarch64-linux-gnu.2.28
zig build dsv41-serve "$target" -Doptimize=ReleaseFast -Dnvcc="$nvcc" -Ddsv41-nvcc="$nvcc" -Dsm=121
zig build grammar "$target" -Doptimize=ReleaseFast -Dxgrammar="$xg"
# The CPU tools build for the host whatever -Dtarget says (zig/build/dsv41_assets.zig, dsv41_shared.zig): ReleaseSafe,
# for the CPU of the machine building them, which differs from one runner to the next. They run on the Spark's cores
# (Cortex-X925 and Cortex-A725), so the tools may use no instruction one of them lacks.
zig build dsv41-assets dsv41-engram-pack
probe=$(mktemp -d)
printf 'pub fn main() void {}\n' > "$probe/e.zig"
features() { (cd "$probe" && zig build-exe e.zig "$@" --show-builtin) | sed -n '/features = /,/}),/p' | grep -o '\.[a-z0-9_]*,' | tr -d '.,' | sort -u; }
features > "$probe/host"
features -target aarch64-linux-gnu -mcpu=cortex_x925 > "$probe/x925"
features -target aarch64-linux-gnu -mcpu=cortex_a725 > "$probe/a725"
# the cryptographic extensions, optional in both cores and so absent from Zig's models of them: every GB10 core
# has them (its /proc/cpuinfo: aes pmull sha2 sha3 sm4)
for core in x925 a725; do
  printf '%s\n' aes sha2 sha3 sm4 | sort -u - "$probe/$core" -o "$probe/$core"
done
# what the build host has beyond both cores, less the tuning hints (no instruction comes of them)
comm -12 "$probe/x925" "$probe/a725" > "$probe/both"
comm -23 "$probe/host" "$probe/both" > "$probe/beyond"
# grep's "no line kept" alone is not a failure; a failing comm above is, by set -e
extra=$({ grep -vxE 'disable_maximize_scalable_bandwidth|avoid_[a-z0-9_]+|max_interleave_factor_[0-9]+|use_[a-z0-9_]+|fuse_[a-z0-9_]+|predictable_select_expensive|alu_lsl_fast|cmp_bcc_fusion|enable_select_opt|use_postra_scheduler' "$probe/beyond" || [ $? -eq 1 ]; })
# each such feature, refused unless the tools hold none of its instructions: a compiler emits these only where the
# code asks for them by name, so their absence from the disassembly is the proof. A feature not listed is refused.
tools="zig-out/bin/tf-dsv41-assets zig-out/bin/tf-dsv41-token-map zig-out/bin/tf-dsv41-engram-pack"
# into a file, every objdump's failure its own: a pipe into grep -q would die of SIGPIPE at the first match, and
# under pipefail read as no match
for t in $tools; do objdump -d --no-show-raw-insn "$t"; done > "$probe/tools.dis"
lacking=""
for f in $extra; do
  case "$f" in
    rand) pat='rndr|rndrrs|s3_3_c2_c4_[01]' ;;
    ls64) pat='ld64b|st64b' ;;
    brbe) pat='brb[[:space:]]|sys[[:space:]]+#1,[[:space:]]*c7,[[:space:]]*c2,[[:space:]]*#[45]' ;;
    *) lacking="$lacking $f"; continue ;;
  esac
  if grep -qiE "[[:space:]]($pat)" "$probe/tools.dis"; then
    lacking="$lacking $f"
  else
    echo "the build host has $f, a GB10 core lacks it: none of its instructions is in the CPU tools"
  fi
done
[ -z "$extra" ] && echo "the build host has no instruction set feature a GB10 core lacks"
if [ -n "$lacking" ]; then
  echo "the CPU tools may use features a GB10 core lacks:$lacking" >&2
  exit 1
fi

# The host tests that need no GPU, on the patched tree: the asset commands, the token map, the shared checkpoint
# code, the serving contracts and the environment's refusals.
zig build test-dsv41-assets-host test-dsv41-token-map test-dsv41-shared test-dsv41-serve-host test-dsv41-env-host

# The reference tree the generators import: TensorFold 0.6.0 and the reference recipe's three patches, as its
# fetch-reference.sh makes it.
for p in 0001-spark-stack-060 0002-deepseek-v41-family 0003-dsv41-literal-added-tokens; do
  git -C "$ref" apply --whitespace=nowarn "$recipe/patches/$p.patch"
done
test -f "$ref/src/tensorfold/families/deepseek_v41/cuda/rope.py"

name="tensorfold-$TENSORFOLD_VERSION"
stage=$(mktemp -d)/$name
mkdir -p "$stage/bin" "$stage/lib" "$stage/tools" "$stage/reference" "$stage/vision/inference" "$stage/LICENSES"
install -m 0755 zig-out/bin/tensorfold-dsv41 zig-out/bin/tf-dsv41 zig-out/bin/tf-dsv41-assets \
  zig-out/bin/tf-dsv41-token-map zig-out/bin/tf-dsv41-engram-pack "$stage/bin/"
# structured output's library, beside bin/ where the engine looks for it
install -m 0644 zig-out/native/lib/libtfgrammar.so "$stage/lib/"
# the mailbox / RoCE kernels TF_TP_KERNEL_IMAGE names, built as zig/build/tp.zig builds them for one SM
"$nvcc" -fatbin -O3 -std=c++17 -gencode=arch=compute_121,code=sm_121 -o "$stage/lib/tp_mailbox.fatbin" zig/src/fabric/tp/mailbox.cu
# the image codecs, by the names the server loads them by (each a file, no links)
install -m 0644 "$jpeg_lib" "$webp_lib" "$stage/lib/"
# the prepare step's generators: the Triton AOT fill, its options and the engine's signature table, the RoPE tables
t=$recipe/engine/zig/tools/zig
install -m 0644 "$t/triton_fill.py" "$t/dsv41_m1_capture.py" "$t/dsv41_rope_tables.py" "$t/dsv41_triton_options.json" "$stage/tools/"
install -m 0644 zig/src/families/deepseek_v41/fixtures/aot-sigs.json "$stage/tools/"
mkdir -p "$stage/tools/dsv41_triton/dsv41_zig_triton"
install -m 0644 "$t"/dsv41_triton/dsv41_zig_triton/*.py "$stage/tools/dsv41_triton/dsv41_zig_triton/"
# the patched reference: its Python source and its notices (the patches extend THIRD_PARTY_NOTICES.md)
cp -r "$ref/src" "$ref/LICENSES" "$stage/reference/"
install -m 0644 "$ref/LICENSE" "$ref/NOTICE" "$ref/THIRD_PARTY_NOTICES.md" "$stage/reference/"
{
  echo "upstream https://github.com/ashhart/TensorFold $(git -C "$ref" rev-parse HEAD)"
  echo "recipe https://github.com/jayleaton/deepseek-v41-tensorfold-spark $PATCHES_COMMIT"
  (cd "$recipe" && sha256sum patches/*.patch)
} > "$stage/reference/REFERENCE-SOURCE.txt"
find "$stage/reference" -name '__pycache__' -prune -exec rm -rf {} +
# the vision encoder, run from the archive by the runtime image's Python (vision/vision_encoder.py): the encoder, the
# JPEG fallback beside it, and the reference modules in inference/, where the encoder and image_processor.py look
v=$mia/tools/vision
install -m 0644 "$v/vision_encoder.py" "$v/jpeg_recovery.py" "$stage/vision/"
install -m 0644 "$v/inference/vision.py" "$v/inference/image_processor.py" "$v/inference/config.json" "$stage/vision/inference/"
{
  echo "recipe https://github.com/MiaAI-Lab/DeepSeek-V4.1-Flash-1214-2x-DGX-Sparks $MIA_COMMIT"
  grep 'tools/vision/' "$mia_sums"
} > "$stage/vision/SOURCE.txt"
# the engine settings voice serves with
install -m 0644 "$(dirname "$0")/profile.env" "$stage/"
# licenses: voice's NOTICE for the whole archive, then each component's own
install -m 0644 "$(dirname "$0")/NOTICE" "$stage/"
install -m 0644 LICENSE NOTICE THIRD_PARTY_NOTICES.md "$stage/LICENSES/"
cp -r LICENSES/. "$stage/LICENSES/"
install -m 0644 "$mia/LICENSE" "$stage/LICENSES/mia-recipe-Apache-2.0.txt"
install -m 0644 "$mia/NOTICE" "$stage/LICENSES/mia-recipe-NOTICE.txt"
install -m 0644 "$xg/LICENSE" "$stage/LICENSES/xgrammar-Apache-2.0.txt"
install -m 0644 "$xg/NOTICE" "$stage/LICENSES/xgrammar-NOTICE.txt"
# dlpack's headers are compiled in beside xgrammar's, as upstream's own grammar build ships them (zig/build/grammar.zig)
install -m 0644 "$xg/3rdparty/dlpack/LICENSE" "$stage/LICENSES/dlpack-Apache-2.0.txt"
install -m 0644 "$recipe/LICENSE" "$stage/LICENSES/recipe-Apache-2.0.txt"
install -m 0644 "$recipe/NOTICE" "$stage/LICENSES/recipe-NOTICE.txt"
install -m 0644 "$recipe/engine/zig/NOTICE" "$stage/LICENSES/recipe-engine-NOTICE.txt"
install -m 0644 "$recipe/engine/zig/LICENSES/MIT.txt" "$stage/LICENSES/recipe-engine-MIT.txt"
# the codecs' licenses, as their binary distributions call for: libjpeg-turbo's (the IJG License in README.ijg, the
# Modified BSD License in LICENSE.md), libwebp's (BSD 3-Clause, with its patent grant)
install -m 0644 "$cbuild/libjpeg-turbo-$JPEG_TURBO_VERSION/LICENSE.md" "$stage/LICENSES/libjpeg-turbo-LICENSE.md"
install -m 0644 "$cbuild/libjpeg-turbo-$JPEG_TURBO_VERSION/README.ijg" "$stage/LICENSES/libjpeg-turbo-README.ijg"
install -m 0644 "$cbuild/libwebp-$WEBP_VERSION/COPYING" "$stage/LICENSES/libwebp-BSD-3-Clause.txt"
install -m 0644 "$cbuild/libwebp-$WEBP_VERSION/PATENTS" "$stage/LICENSES/libwebp-PATENTS.txt"
# the vision encoder's: DeepSeek's reference modules, and the encoder's origin
install -m 0644 "$src/licenses/deepseek-LICENSE" "$stage/LICENSES/deepseek-MIT.txt"
install -m 0644 "$src/licenses/dsgx10-LICENSE" "$stage/LICENSES/dsgx10-MIT.txt"
# the engine's commit, and the series applied to it
git rev-parse HEAD > "$stage/ENGINE_COMMIT"
{
  echo "recipe https://github.com/MiaAI-Lab/DeepSeek-V4.1-Flash-1214-2x-DGX-Sparks $MIA_COMMIT"
  grep 'zig/patches-upstream/' "$mia_sums"
  echo "voice $(sha256sum < "$(dirname "$0")/env-test-count.patch" | cut -d' ' -f1)  env-test-count.patch (the host test's count; nothing built)"
} > "$stage/PATCHES"

# every program runs: no library it needs is missing from the image
for p in "$stage"/bin/* "$stage"/lib/*.so*; do
  if ldd "$p" | grep -q 'not found'; then echo "$p: a library is missing" >&2; ldd "$p" >&2; exit 1; fi
done
"$stage/bin/tf-dsv41-assets" --help

mkdir -p "$out"
# flat: the node mounts the unpacked archive at /engine, its programs in bin/
a=$out/$name-linux-arm64.tar.gz
tar -C "$stage" --owner=0 --group=0 --numeric-owner --sort=name --mtime=@0 -cf - . | gzip -n > "$a"
(cd "$out" && sha256sum "$(basename "$a")" > "$(basename "$a").sha256")
cat "$a.sha256"
