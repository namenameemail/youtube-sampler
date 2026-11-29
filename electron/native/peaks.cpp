#include <napi.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <fstream>
#include <limits>
#include <string>
#include <vector>

namespace {

uint16_t read16(const uint8_t* p) {
  return uint16_t(p[0]) | (uint16_t(p[1]) << 8);
}

uint32_t read32(const uint8_t* p) {
  return uint32_t(p[0]) | (uint32_t(p[1]) << 8) | (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24);
}

struct WavInfo {
  uint32_t sample_rate = 0;
  uint16_t channels = 0;
  uint16_t bits = 0;
  std::streamoff data_offset = 0;
  uint32_t data_bytes = 0;
};

WavInfo readInfo(std::ifstream& in) {
  uint8_t head[12];
  in.read(reinterpret_cast<char*>(head), 12);
  if (!in || std::string(reinterpret_cast<char*>(head), 4) != "RIFF" ||
      std::string(reinterpret_cast<char*>(head + 8), 4) != "WAVE") {
    throw std::runtime_error("not a wav file");
  }

  WavInfo info;
  while (in) {
    uint8_t chunk[8];
    in.read(reinterpret_cast<char*>(chunk), 8);
    if (!in) break;
    const std::string id(reinterpret_cast<char*>(chunk), 4);
    const uint32_t size = read32(chunk + 4);
    if (id == "fmt ") {
      std::vector<uint8_t> fmt(size);
      in.read(reinterpret_cast<char*>(fmt.data()), size);
      if (!in || size < 16) throw std::runtime_error("wav header incomplete");
      info.channels = read16(fmt.data() + 2);
      info.sample_rate = read32(fmt.data() + 4);
      info.bits = read16(fmt.data() + 14);
    } else if (id == "data") {
      info.data_offset = in.tellg();
      info.data_bytes = size;
      in.seekg(size, std::ios::cur);
    } else {
      in.seekg(size, std::ios::cur);
    }
    if (size % 2) in.seekg(1, std::ios::cur);
  }

  if (!info.sample_rate || !info.channels || info.bits != 16 || !info.data_bytes) {
    throw std::runtime_error("unsupported wav");
  }
  return info;
}

Napi::Value computePeaks(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsString() || !info[1].IsNumber()) {
    throw Napi::TypeError::New(env, "computePeaks(wavPath, buckets)");
  }

  const std::string path = info[0].As<Napi::String>();
  uint32_t buckets = info[1].As<Napi::Number>().Uint32Value();
  if (buckets < 1) buckets = 1;
  if (buckets > 65536) buckets = 65536;

  std::ifstream in(path, std::ios::binary);
  if (!in) throw Napi::Error::New(env, "file not found");

  WavInfo wav;
  try {
    wav = readInfo(in);
  } catch (const std::runtime_error& err) {
    throw Napi::Error::New(env, err.what());
  }

  const uint64_t sample_count = wav.data_bytes / 2;
  const uint64_t duration_ms = static_cast<uint64_t>(
      std::llround(static_cast<double>(sample_count) / wav.sample_rate * 1000.0));
  const double end_sec = std::max<uint64_t>(duration_ms, 1) / 1000.0;
  uint64_t total = static_cast<uint64_t>(std::ceil(end_sec * wav.sample_rate));
  if (total > sample_count) total = sample_count;

  Napi::Float32Array out = Napi::Float32Array::New(env, static_cast<size_t>(buckets) * 2);
  for (size_t i = 0; i < out.ElementLength(); i++) out[i] = 0;
  if (total == 0) return out;

  std::vector<float> mins(buckets, std::numeric_limits<float>::max());
  std::vector<float> maxs(buckets, std::numeric_limits<float>::lowest());
  const double per_bucket = static_cast<double>(total) / buckets;
  const float scale = 1.f / 32767.f;

  in.clear();
  in.seekg(wav.data_offset);
  std::vector<int16_t> buf(8192);
  uint64_t index = 0;
  while (index < total) {
    const size_t want = static_cast<size_t>(std::min<uint64_t>(buf.size(), total - index));
    in.read(reinterpret_cast<char*>(buf.data()), static_cast<std::streamsize>(want * 2));
    if (in.gcount() != static_cast<std::streamsize>(want * 2)) {
      throw Napi::Error::New(env, "truncated wav");
    }
    for (size_t n = 0; n < want; n++) {
      const float value = buf[n] * scale;
      const size_t bucket = std::min(
          static_cast<size_t>(buckets - 1),
          static_cast<size_t>(std::floor(static_cast<double>(index) / per_bucket)));
      mins[bucket] = std::min(mins[bucket], value);
      maxs[bucket] = std::max(maxs[bucket], value);
      index++;
    }
  }

  for (uint32_t i = 0; i < buckets; i++) {
    out[i * 2] = mins[i] == std::numeric_limits<float>::max() ? 0.f : mins[i];
    out[i * 2 + 1] = maxs[i] == std::numeric_limits<float>::lowest() ? 0.f : maxs[i];
  }
  return out;
}

}  // namespace

Napi::Object init(Napi::Env env, Napi::Object exports) {
  exports.Set("computePeaks", Napi::Function::New(env, computePeaks));
  return exports;
}

NODE_API_MODULE(peaks, init)
