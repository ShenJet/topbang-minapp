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
      this.setData({
        thumbFailed: false,
        broken: false,
        imgSrc: thumb || cover
      });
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
