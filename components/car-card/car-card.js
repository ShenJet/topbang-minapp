const imageCache = require('../../utils/image-cache');

Component({
  properties: {
    vehicle: {
      type: Object,
      value: {},
      observer(vehicle) {
        this.applySource(vehicle);
      }
    }
  },

  data: {
    // 列表首图：优先小图，加载失败自动回退 cover，再失败显示占位
    imgSrc: '',
    thumbFailed: false,
    broken: false
  },

  methods: {
    applySource(vehicle) {
      const thumb = (vehicle && vehicle.cover_thumb_url) || '';
      const cover = (vehicle && vehicle.cover_url) || '';
      // 命中本地缓存就直接读文件，没命中先用远端地址，加载完再偷偷存一份
      this.remoteThumb = thumb;
      this.setData({
        thumbFailed: false,
        broken: false,
        imgSrc: imageCache.get(thumb) || thumb || cover
      });
    },

    onImageLoad() {
      const src = this.remoteThumb;
      if (!src) return;
      // 只有当前用的是远端地址才需要预热；已经是本地文件就跳过
      if (/^https?:\/\//.test(this.data.imgSrc)) imageCache.prefetch(src);
    },

    onImageError() {
      if (!this.data.thumbFailed) {
        const cover = (this.data.vehicle && this.data.vehicle.cover_url) || '';
        if (cover && cover !== this.data.imgSrc) {
          this.setData({ thumbFailed: true, imgSrc: cover });
          return;
        }
      }
      this.setData({ broken: true });
    }
  },

  lifetimes: {
    attached() {
      this.applySource(this.data.vehicle);
    }
  }
});
